import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { constants, setPriority } from "node:os";
import { join } from "node:path";
import { DATA_DIR, type DaemonConfig } from "./config.ts";
import type { DB } from "./db/index.ts";
import type { Embedder } from "./embed/index.ts";
import { onBattery } from "./hardware.ts";
import { processQueue, queued, scan, stateCounts } from "./ingest/index.ts";
import { recordFeedback, type Feedback } from "./search/feedback.ts";
import { searchWithMeta, type SearchOptions } from "./search/index.ts";
import type { Previews } from "./shared/previews.ts";
import type { WorkerClient } from "./shared/worker.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sum of "GPU Engine ... 3D" utilization in Get-Counter output, ignoring one process. */
export function parseGpuCounters(out: string, ignorePid: number): number {
  let sum = 0;
  for (const line of out.split(/\r?\n/)) {
    const m = /^(.*?)\t([\d.]+)$/.exec(line.trim());
    if (!m || m[1]!.includes(`pid_${ignorePid}_`)) continue;
    sum += Number(m[2]);
  }
  return sum;
}

/**
 * 3D-engine utilization of everything except this process, in percent (Windows performance
 * counters; ~0.3 s per call). Elsewhere it reports 0, so indexing never pauses.
 */
export function gpuUsage(ignorePid = process.pid): Promise<number> {
  if (process.platform !== "win32") return Promise.resolve(0);
  const script =
    "(Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage' -ErrorAction SilentlyContinue).CounterSamples | " +
    'ForEach-Object { "$($_.InstanceName)`t$($_.CookedValue)" }';
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15_000 }, (err, out) =>
      resolve(err ? 0 : parseGpuCounters(out, ignorePid)),
    );
  });
}

export interface IndexerOptions {
  db: DB;
  worker: WorkerClient;
  embedder: Embedder;
  cfg: DaemonConfig;
  log: (s: string) => void;
  /** Pause while other programs use more than this much of the GPU's 3D engine (percent). */
  gpuBusyPercent?: number;
  /** Check the GPU at all (off when models run on the CPU). Default true. */
  gpuPause?: boolean;
  /** Pause while on battery. Default false. */
  pauseOnBattery?: boolean;
  /** Files per indexing slice (smaller on the CPU so pauses take effect sooner). Default 10. */
  slice?: number;
  gpuCheckMs?: number;
  rescanMs?: number;
  /**
   * Runs after each indexing pass (the organize job: receipt fields, categories). Gets a check that
   * says to stop, true while the GPU is busy.
   */
  afterIndex?: (shouldStop: () => Promise<boolean>) => Promise<void>;
  /** For tests: replace the GPU and battery probes. */
  gpu?: () => Promise<number>;
  battery?: () => Promise<boolean>;
}

/**
 * Background indexing: scan at start, on file changes (debounced) and hourly; process the queue
 * in small slices at below-normal priority, pausing while the GPU is busy (games, video).
 */
export class Indexer {
  state: "idle" | "scanning" | "indexing" | "paused" = "idle";
  /** Why the indexer is paused, while it is. */
  pausedFor: "gpu" | "battery" | null = null;
  /** Files done and left in the current pass, for /status (a first index on a CPU takes hours). */
  progress = { done: 0, left: 0 };
  private running = false;
  private again = false;
  private watchers: FSWatcher[] = [];
  private timers: NodeJS.Timeout[] = [];
  private lastCheck: { at: number; reason: "gpu" | "battery" | null } = { at: 0, reason: null };

  constructor(private o: IndexerOptions) {}

  /** Index different folders from now on. */
  setRoots(roots: string[]) {
    this.o.cfg.roots = roots;
    if (!this.timers.length) return; // not started yet
    this.watchRoots();
    void this.run();
  }

  start() {
    try {
      setPriority(process.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /* not permitted: keep normal priority */
    }
    this.watchRoots();
    this.timers.push(setInterval(() => void this.run(), this.o.rescanMs ?? 3_600_000));
    void this.run();
  }

  private watchRoots() {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    let debounce: NodeJS.Timeout | undefined;
    for (const root of this.o.cfg.roots) {
      try {
        this.watchers.push(
          watch(root, { recursive: true }, () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => void this.run(), 10_000);
          }),
        );
      } catch {
        /* missing root: the periodic rescan picks it up when it appears */
      }
    }
  }

  stop() {
    for (const w of this.watchers) w.close();
    for (const t of this.timers) clearInterval(t);
  }

  /** Why background work should wait right now (battery first: it is the cheaper check), or null. */
  async pauseReason(): Promise<"gpu" | "battery" | null> {
    const every = this.o.gpuCheckMs ?? 30_000;
    if (Date.now() - this.lastCheck.at < every) return this.lastCheck.reason;
    let reason: "gpu" | "battery" | null = null;
    if (this.o.pauseOnBattery && (await (this.o.battery ?? onBattery)())) reason = "battery";
    else if ((this.o.gpuPause ?? true) && (await (this.o.gpu ?? gpuUsage)()) > (this.o.gpuBusyPercent ?? 30)) reason = "gpu";
    this.lastCheck = { at: Date.now(), reason };
    return reason;
  }

  /** One scan-and-index pass; a request during a pass schedules one more pass. */
  async run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        this.state = "scanning";
        const { db, worker, embedder, cfg, log } = this.o;
        const cloudCheck = process.platform === "win32" ? (p: string[]) => worker.cloudCheck(p) : undefined;
        const s = await scan(db, { roots: cfg.roots, excludeDirs: cfg.excludeDirs, cloudCheck });
        if (s.added || s.changed || s.tombstoned) log(`scan: ${s.added} new · ${s.changed} changed · ${s.tombstoned} removed`);
        const slice = this.o.slice ?? 10;
        this.progress = { done: 0, left: queued(db) };
        for (;;) {
          const why = await this.pauseReason();
          if (why) {
            if (this.pausedFor !== why) log(why === "gpu" ? "GPU busy: indexing paused" : "on battery: indexing paused");
            this.state = "paused";
            this.pausedFor = why;
            await sleep(this.o.gpuCheckMs ?? 30_000);
            continue;
          }
          this.pausedFor = null;
          this.state = "indexing";
          const r = await processQueue(db, { worker, embedder, limit: slice });
          const done = r.indexed + r.linked + r.failed;
          this.progress = { done: this.progress.done + done, left: queued(db) };
          if (done) log(`indexed ${r.indexed} · linked ${r.linked} · failed ${r.failed}`);
          if (done < slice) break;
        }
        if (this.o.afterIndex) {
          this.state = "indexing";
          await this.o.afterIndex(async () => (await this.pauseReason()) !== null);
        }
      } while (this.again);
    } catch (e) {
      this.o.log(`indexer error: ${(e as Error).message}`);
    } finally {
      this.state = "idle";
      this.pausedFor = null;
      this.running = false;
    }
  }
}

export interface ServeOptions {
  db: DB;
  embedder: Embedder | null;
  token: string;
  port: number;
  indexer?: Indexer;
  /** Always-on rerank/expand (config switches; off by default). */
  searchOpts?: Pick<SearchOptions, "rerank" | "expand">;
  /** Rerank/expand for one "search harder" request (deep=1); loads its models on first use. */
  deep?: () => Promise<Pick<SearchOptions, "rerank" | "expand">>;
  /** Settings the popup needs: folders it may show thumbnails from, and its shortcut. */
  popup?: { roots: string[]; hotkey: string };
  /** Draws the small PDF pictures in the popup's results. */
  previews?: Previews;
  /** Model tier in use, reported by /status. */
  tier?: string;
  /** First-run setup and folder choice, when running as the installed app. */
  setup?: {
    state: () => import("./app.ts").SetupState;
    defaults: () => string[];
    /** Check a folder before it is added to the list; nothing is saved. */
    find: (path: unknown) => { path: string } | { problem: string };
    /** The "never search" list in use and the built-in one. */
    ignored: () => { ignore: string[]; ignoreDefaults: string[] };
    /** Check a new entry for that list; nothing is saved. */
    checkIgnore: (text: unknown) => { entry: string } | { problem: string };
    /** Save the folders and, when given, the whole "never search" list. */
    apply: (roots: unknown, ignore?: unknown) => void;
  };
}

/**
 * Origins allowed to call the API from a browser context: the Tauri popup (production webview
 * on Windows and macOS) and its Vite dev server. Other web pages can't read the token anyway, but
 * without CORS headers they also can't read responses.
 */
export const ALLOWED_ORIGINS = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://localhost:1420"]);

function readJson(req: IncomingMessage, limit = 4096): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
      if (body.length > limit) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "null"));
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Localhost API. Bearer token required.
 *   GET  /search?q=&n=&log=0|1&deep=0|1   results; log=1 records the search and returns queryId
 *   POST /feedback {queryId, fileId, action: open|open_folder|none, rank}
 *   GET  /preview?id=                      a PDF's first page as a data: URL, or null
 *   GET  /status                           file counts and indexer state
 *   GET  /config                           roots and hotkey, for the popup
 *   POST /reindex                          start a scan-and-index pass
 *   GET  /setup                            first-run state and folders (installed app only)
 *   POST /setup {roots}                    choose folders; the first call also starts setup
 */
export function startServer(o: ServeOptions): Promise<{ server: Server; port: number }> {
  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors: Record<string, string> =
      origin && ALLOWED_ORIGINS.has(origin)
        ? { "access-control-allow-origin": origin, vary: "Origin", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST" }
        : {};
    const send = (code: number, body: unknown) => {
      if (code === 204) {
        res.writeHead(204, cors);
        return res.end();
      }
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", ...cors });
      res.end(JSON.stringify(body));
    };
    // CORS preflight carries no Authorization header; answer it before the token check.
    if (req.method === "OPTIONS") {
      res.writeHead(cors["access-control-allow-origin"] ? 204 : 403, cors);
      return res.end();
    }
    if (req.headers.authorization !== `Bearer ${o.token}`) return send(401, { error: "unauthorized" });
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && url.pathname === "/search") {
        const q = url.searchParams.get("q")?.trim();
        if (!q) return send(400, { error: "missing q" });
        const t0 = performance.now();
        const n = Math.min(50, Math.max(1, Number(url.searchParams.get("n")) || 10));
        const log = url.searchParams.get("log") === "1";
        const deep = url.searchParams.get("deep") === "1";
        const extra = deep && o.deep ? { ...(await o.deep()), forceExpand: true } : o.searchOpts;
        const { hits, queryId } = await searchWithMeta(o.db, o.embedder, q, { limit: n, log, ...extra });
        return send(200, { q, ms: Math.round(performance.now() - t0), queryId, deep: deep && !!o.deep, hits });
      }
      if (req.method === "POST" && url.pathname === "/feedback") {
        try {
          recordFeedback(o.db, (await readJson(req)) as Feedback);
        } catch (e) {
          return send(400, { error: (e as Error).message });
        }
        return send(204, null);
      }
      if (req.method === "GET" && url.pathname === "/preview") {
        // By id, not path: only files in the index can be drawn.
        const f = o.db
          .prepare("SELECT path, mtime FROM files WHERE id = ? AND deleted_at IS NULL AND lower(ext) = '.pdf'")
          .get(Number(url.searchParams.get("id"))) as { path: string; mtime: number } | undefined;
        return send(200, { image: f && o.previews ? await o.previews.get(f.path, f.mtime) : null });
      }
      if (req.method === "GET" && url.pathname === "/status") {
        const ix = o.indexer;
        return send(200, {
          files: stateCounts(o.db),
          indexer: ix?.state ?? "off",
          ...(ix?.pausedFor ? { pausedFor: ix.pausedFor } : {}),
          ...(ix && ix.state !== "idle" ? { progress: ix.progress } : {}),
          ...(o.tier ? { tier: o.tier } : {}),
          deep: !!o.deep,
          ...(o.setup ? { setup: o.setup.state() } : {}),
        });
      }
      if (req.method === "GET" && url.pathname === "/config") {
        return send(200, o.popup ?? { roots: [], hotkey: "Alt+Space" });
      }
      if (o.setup && req.method === "POST" && url.pathname === "/setup/folder") {
        return send(200, o.setup.find(((await readJson(req, 64_000)) as { path?: unknown } | null)?.path));
      }
      if (o.setup && req.method === "POST" && url.pathname === "/setup/ignore") {
        return send(200, o.setup.checkIgnore(((await readJson(req, 64_000)) as { text?: unknown } | null)?.text));
      }
      if (o.setup && url.pathname === "/setup") {
        if (req.method === "GET") {
          const defaults = o.setup.defaults().filter((r) => existsSync(r));
          return send(200, { ...o.setup.state(), roots: o.popup?.roots ?? [], defaults, ...o.setup.ignored() });
        }
        if (req.method === "POST") {
          try {
            const body = (await readJson(req, 256_000)) as { roots?: unknown; ignore?: unknown } | null;
            o.setup.apply(body?.roots, body?.ignore);
          } catch (e) {
            return send(400, { error: (e as Error).message });
          }
          return send(204, null);
        }
      }
      if (req.method === "POST" && url.pathname === "/reindex") {
        void o.indexer?.run();
        return send(202, { ok: true });
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send(500, { error: (e as Error).message });
    }
  });
  return new Promise((resolve, reject) => server.once("error", reject).listen(o.port, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port })));
}

/** A fresh random token, written where local clients (the popup) can read it. */
export function writeToken(dir = DATA_DIR, token = randomBytes(24).toString("hex")): string {
  writeFileSync(join(dir, "token"), token, { mode: 0o600 });
  return token;
}
