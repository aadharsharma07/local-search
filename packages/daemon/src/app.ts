// `lsd app`: the daemon as the installed app runs it. Nobody using it has a terminal, so it starts
// answering at once, does first-run setup through the API (the popup shows it), downloads models
// with progress, and keeps retrying when there is no internet connection.

import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize, resolve } from "node:path";
import { CONFIG_PATH, DATA_DIR, defaultPython, DEFAULT_EXCLUDES, defaultRoots, loadDaemonConfig, writeAppConfig, writeIgnore, type DaemonConfig } from "./config.ts";
import { openDb, type DB } from "./db/index.ts";
import { deepSearch, IdleLoader, loadExpander, loadReranker, openOrganizer } from "./embed/extras.ts";
import { EMBEDDINGGEMMA, LlamaEmbedder, type Embedder } from "./embed/index.ts";
import { organize } from "./enrich/organize.ts";
import { forgetOutside } from "./ingest/index.ts";
import { detectHardware, getSharedLlama } from "./hardware.ts";
import { localModelPath, modelUris, resolveModels, type ResolvedModels } from "./models.ts";
import { Indexer, startServer, writeToken, type ServeOptions } from "./serve.ts";
import { LOG_MAX_BYTES, removeStartup } from "./startup.ts";
import { isPathEntry } from "./shared/ignore.ts";
import { INDEXED_KINDS, kindFor } from "./shared/kinds.ts";
import { Previews } from "./shared/previews.ts";
import { WorkerClient } from "./shared/worker.ts";

/** What the popup shows while the app gets ready. */
export interface SetupState {
  /**
   * welcome: waiting for the user to confirm folders. starting: reading hardware or loading the
   * model. downloading: fetching the search model. ready: searching works.
   */
  phase: "welcome" | "starting" | "downloading" | "ready";
  /** Bytes of the current download. */
  done: number;
  total: number;
  /** A problem in plain words; the app keeps retrying while it is set. */
  problem: string | null;
  /** Optional models still downloading in the background once search is ready. */
  extras: { left: number; done: number; total: number } | null;
}

export const newSetupState = (phase: SetupState["phase"]): SetupState => ({ phase, done: 0, total: 0, problem: null, extras: null });

/** Turn a download or load error into something a person can act on. */
export function friendlyProblem(e: unknown): string {
  const err = e as { message?: string; code?: string; cause?: { code?: string } };
  const text = `${err?.code ?? ""} ${err?.cause?.code ?? ""} ${err?.message ?? e}`;
  if (/ENOSPC|no space/i.test(text)) return "Your disk is full. Free up some space and this will continue.";
  if (/ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|ENETUNREACH|fetch failed|network|socket/i.test(text)) return "No internet connection. Trying again shortly.";
  return "Something went wrong while getting ready. Trying again shortly.";
}

/** Run fn until it succeeds, reporting each failure; waits longer between tries, up to a minute. */
export async function untilDone<T>(fn: () => Promise<T>, onProblem: (e: unknown) => void, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      onProblem(e);
      await wait(Math.min(60_000, 5_000 * 2 ** i));
    }
  }
}

/**
 * Folders sent by the popup: full paths to existing directories, no duplicates. Folders already in
 * use may be missing (an unplugged drive). Throws if none are left.
 */
export function checkRoots(input: unknown, current: string[] = []): string[] {
  if (!Array.isArray(input)) throw new Error("roots must be a list");
  const out: string[] = [];
  for (const r of input) {
    if (typeof r !== "string" || !isAbsolute(r)) throw new Error("roots must be full paths");
    const p = normalize(r);
    const known = current.some((c) => normalize(c).toLowerCase() === p.toLowerCase());
    if (!known && (!existsSync(p) || !statSync(p).isDirectory())) throw new Error("folder not found");
    if (!out.some((o) => o.toLowerCase() === p.toLowerCase())) out.push(p);
  }
  if (!out.length) throw new Error("choose at least one folder");
  return out;
}

/**
 * A folder the user typed, pasted or dropped. Accepts what people paste: quotes (Explorer's "Copy as
 * path"), forward slashes, ~ and %USERPROFILE%. Returns the clean path, or a problem in plain words.
 */
export function findFolder(input: unknown): { path: string } | { problem: string } {
  const r = findPath(input);
  if ("problem" in r) return r;
  return r.folder ? { path: r.path } : { problem: `${basename(r.path)} is a file. Add the folder it's in instead.` };
}

function findPath(input: unknown): { path: string; folder: boolean } | { problem: string } {
  const text = (typeof input === "string" ? input : "").trim().replace(/^"(.*)"$/, "$1").trim();
  if (!text) return { problem: "Type or paste a folder path first." };
  const full = text
    .replace(/%([^%]+)%/g, (all, name: string) => process.env[name] ?? all)
    .replace(/^~(?=$|[\\/])/, () => homedir());
  // "C:" alone means the current folder on C: to Windows; people mean the drive.
  const path = /^[a-z]:$/i.test(full) ? `${full}\\` : full;
  if (!isAbsolute(path) || (process.platform === "win32" && !/^([a-z]:[\\/]|[\\/]{2})/i.test(path))) {
    return { problem: `Use the full path, like ${process.platform === "win32" ? "C:\\Users\\you\\Pictures" : "/Users/you/Pictures"}.` };
  }
  const clean = resolve(path);
  try {
    return { path: clean, folder: statSync(clean).isDirectory() };
  } catch (e) {
    const denied = ["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "");
    return { problem: denied ? `Windows won't let the app open ${clean}.` : `Can't find ${clean}. Check the spelling.` };
  }
}

/**
 * An entry for the "never search" list as the user typed, pasted or dropped it: a file type (.psd,
 * *.psd or psd), a name, or a full path. Returns the entry to store, or a problem in plain words.
 */
export function checkIgnore(input: unknown): { entry: string } | { problem: string } {
  const text = (typeof input === "string" ? input : "").trim().replace(/^"(.*)"$/, "$1").trim();
  if (!text) return { problem: "Type a file type, a name or a path first." };
  if (isPathEntry(text) || /^([a-z]:|~|%)/i.test(text)) {
    const r = findPath(text);
    return "problem" in r ? r : { entry: r.path };
  }
  if (/[<>:"|?]/.test(text)) return { problem: `Names can't contain < > : " | or ?` };
  const type = text.replace(/^\*(?=\.[^*]+$)/, ""); // *.psd means .psd
  if (/^[.*\s]+$/.test(type)) return { problem: "That would hide everything." };
  return { entry: INDEXED_KINDS.has(kindFor(`.${type}`)) ? `.${type}` : type };
}

/** The "never search" list sent by the popup. */
export function checkIgnoreList(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 1000 || input.some((e) => typeof e !== "string" || !e.trim() || /^[.*\s]+$/.test(e))) {
    throw new Error("ignore must be a list of names, types and paths");
  }
  return input as string[];
}

/** Download one model unless it is already there, with progress. */
async function download(uri: string, dir: string, onProgress: (done: number, total: number) => void): Promise<void> {
  if (localModelPath(uri, dir)) return;
  mkdirSync(dir, { recursive: true });
  const { resolveModelFile } = await import("node-llama-cpp");
  await resolveModelFile(uri, { directory: dir, cli: false, onProgress: (s) => onProgress(s.downloadedSize, s.totalSize) });
}

/** Append-only log in the data folder, rotated at start. The app has no console. */
function fileLogger(file: string): (m: string) => void {
  try {
    if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) {
      copyFileSync(file, `${file}.old`);
      rmSync(file);
    }
  } catch {
    /* held open by another process: keep appending */
  }
  return (m) => {
    const line = `[${new Date().toTimeString().slice(0, 8)}] ${m}`;
    console.error(line);
    try {
      appendFileSync(file, `${line}\n`);
    } catch {
      /* a full disk must not stop search */
    }
  };
}

/** The organize job as an afterIndex hook; `loader` is null when the tier has no organizer. */
export function organizeHook(o: {
  db: DB;
  embedder: Embedder;
  uri: string | null;
  loader: IdleLoader<import("./embed/extras.ts").Organizer> | null;
  log: (m: string) => void;
}): (shouldStop: () => Promise<boolean>) => Promise<void> {
  return async (shouldStop) => {
    try {
      const { loader } = o;
      const r = await organize({ db: o.db, embedder: o.embedder, model: o.uri ?? "none", organizer: loader ? () => loader.get() : null, shouldStop, log: o.log });
      if (r.stopped) o.log("organize: paused (GPU busy or on battery)");
    } catch (e) {
      o.log(`organize error: ${(e as Error).message}`);
    }
  };
}

/** Exit code when another daemon already has the port; the popup then uses that one. */
export const EXIT_PORT_TAKEN = 3;

export async function runApp(o: { parentPid?: number } = {}): Promise<void> {
  mkdirSync(DATA_DIR, { recursive: true });
  const log = fileLogger(join(DATA_DIR, "daemon.log"));
  process.on("uncaughtException", (e) => {
    log(`crashed: ${e.stack ?? e}`);
    process.exit(1); // the popup starts a fresh one
  });
  process.on("unhandledRejection", (e) => log(`unhandled: ${(e as Error)?.stack ?? e}`));

  const modelsDir = join(DATA_DIR, "models");
  const firstRun = !existsSync(CONFIG_PATH);
  let cfg: DaemonConfig;
  try {
    cfg = loadDaemonConfig();
  } catch (e) {
    log(`config.yaml ignored: ${(e as Error).message}`);
    cfg = loadDaemonConfig(join(DATA_DIR, "no-such-config.yaml"));
  }
  // Says "downloading" from the first moment there is a download ahead, so the popup shows progress
  // instead of an empty search.
  const gettingReady = () => (localModelPath(EMBEDDINGGEMMA.uri, modelsDir) ? "starting" : "downloading");
  const db = openDb(join(DATA_DIR, "index.sqlite"));
  const setup = newSetupState(firstRun ? "welcome" : gettingReady());
  let indexer: Indexer | undefined;
  let confirm: () => void = () => {};
  const confirmed = firstRun ? new Promise<void>((r) => (confirm = r)) : Promise.resolve();

  const token = randomBytes(24).toString("hex");
  const serve: ServeOptions = {
    db,
    embedder: null, // keyword search until the model is loaded
    token,
    port: cfg.port,
    popup: { roots: cfg.roots, hotkey: cfg.hotkey },
    previews: new Previews(() => new WorkerClient(defaultPython())),
    setup: {
      state: () => setup,
      defaults: defaultRoots,
      find: findFolder,
      ignored: () => ({ ignore: cfg.excludeDirs, ignoreDefaults: DEFAULT_EXCLUDES }),
      checkIgnore,
      apply: (roots, ignore) => {
        const list = ignore === undefined ? null : checkIgnoreList(ignore);
        const checked = checkRoots(roots, setup.phase === "welcome" ? [] : cfg.roots);
        const low = (l: string[]) => l.map((r) => normalize(r).toLowerCase());
        const usual = low(defaultRoots());
        const same = low(checked).every((r) => usual.includes(r)) && low(defaultRoots().filter((r) => existsSync(r))).every((r) => low(checked).includes(r));
        // The usual folders are left out of the file, so they keep following Windows if it moves them.
        writeAppConfig(same ? null : checked);
        cfg.roots = same ? defaultRoots() : checked;
        if (list) {
          writeIgnore(list);
          cfg.excludeDirs = list;
        }
        serve.popup = { roots: cfg.roots, hotkey: cfg.hotkey };
        const gone = forgetOutside(db, cfg.roots, cfg.excludeDirs);
        if (gone) log(`folders changed: ${gone} files removed from search`);
        if (setup.phase === "welcome") {
          setup.phase = gettingReady();
          confirm();
        }
        indexer?.setRoots(cfg.roots);
      },
    },
  };
  try {
    await startServer(serve);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") {
      log(`port ${cfg.port} is in use: another daemon is running`);
      process.exit(EXIT_PORT_TAKEN);
    }
    throw e;
  }
  writeToken(DATA_DIR, token); // only once the port is ours, so a second start can't break the first
  log(`app started on http://127.0.0.1:${cfg.port}${firstRun ? " · waiting for first-run setup" : ""}`);

  // The popup owns this process: when it is gone (even after a crash), stop too.
  if (o.parentPid) {
    const parent = o.parentPid;
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch {
        log("popup closed: stopping");
        process.exit(0);
      }
    }, 2_000).unref();
  }
  // The app replaces the developer install's logon script; two daemons would fight over the port.
  if (process.env.LSD_PACKAGED && !process.env.LSD_DATA_DIR) {
    try {
      if (removeStartup()) log("removed the old logon script: the app starts itself");
    } catch {
      /* no Startup folder */
    }
  }

  await confirmed;
  const problem = (e: unknown) => {
    setup.problem = friendlyProblem(e);
    log(`setup: ${(e as Error)?.message ?? e}`);
  };

  const { models, embedder } = await untilDone(async () => {
    let models: ResolvedModels;
    if (cfg.models.tier === "auto") models = resolveModels(cfg.models, await detectHardware());
    else {
      models = resolveModels(cfg.models, null);
      await getSharedLlama(models.gpu);
    }
    if (!localModelPath(EMBEDDINGGEMMA.uri, modelsDir)) {
      setup.phase = "downloading";
      await download(EMBEDDINGGEMMA.uri, modelsDir, (done, total) => {
        Object.assign(setup, { done, total, problem: null });
      });
    }
    setup.phase = "starting";
    const embedder = await LlamaEmbedder.load({ ...EMBEDDINGGEMMA, modelsDir });
    return { models, embedder };
  }, problem);
  serve.embedder = embedder;
  serve.tier = models.tier;
  setup.problem = null;
  setup.phase = "ready";
  log(`ready · model tier: ${models.tier} (${models.reason})`);

  const worker = new WorkerClient(defaultPython(), 60_000);
  const wantDeep = cfg.deepSearch && models.deepSearch;
  const loader = models.organizer ? new IdleLoader(() => openOrganizer(modelsDir, models.organizer!)) : null;
  const hook = organizeHook({ db, embedder, uri: models.organizer, loader, log });
  let extrasReady = false;
  indexer = new Indexer({
    db,
    worker,
    embedder,
    cfg,
    log,
    // Until its model is downloaded the organize job waits; the pass below then runs it.
    afterIndex: async (stop) => (extrasReady ? hook(stop) : undefined),
    gpuPause: models.gpuPause,
    gpuBusyPercent: cfg.gpuBusyPercent,
    pauseOnBattery: cfg.pauseOnBattery,
    slice: models.indexSlice,
  });
  serve.indexer = indexer;
  indexer.start();

  // The bigger optional models come afterwards, one at a time, while search already works.
  const uris = modelUris({ organizer: models.organizer, deepSearch: wantDeep }).filter((u) => !localModelPath(u, modelsDir));
  for (const [i, uri] of uris.entries()) {
    await untilDone(async () => {
      setup.extras = { left: uris.length - i, done: 0, total: 0 };
      await download(uri, modelsDir, (done, total) => {
        setup.extras = { left: uris.length - i, done, total };
        setup.problem = null;
      });
    }, problem);
    log(`downloaded ${uri.split("/").pop()}`);
  }
  setup.extras = null;
  setup.problem = null;
  extrasReady = true;
  if (wantDeep) {
    const deep = deepSearch(modelsDir);
    serve.deep = () => deep.get();
  }
  if (cfg.rerank || cfg.expand) {
    serve.searchOpts = {
      ...(cfg.rerank ? { rerank: await loadReranker(modelsDir) } : {}),
      ...(cfg.expand ? { expand: await loadExpander(modelsDir) } : {}),
    };
  }
  if (uris.length) void indexer.run();
}
