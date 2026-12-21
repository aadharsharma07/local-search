#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { bench, compareDeep, writeBench } from "./bench.ts";
import { CONFIG_PATH, DATA_DIR, defaultPython, loadDaemonConfig, REPO_ROOT, writeTier, type DaemonConfig } from "./config.ts";
import { appendTests, suggestTests, why } from "./diagnose.ts";
import { generateTests, makeSpecificityCheck, sampleForGeneration } from "./testgen.ts";
import { deepSearch, IdleLoader, loadExpander, loadReranker, openOrganizer } from "./embed/extras.ts";
import { detectHardware, formatHardware, getSharedLlama } from "./hardware.ts";
import { modelUris, pickTier, resolveModels, TIER_NAMES, TIER_SUMMARY, TIERS, type ResolvedModels, type Tier } from "./models.ts";
import { chooseTier, doctor, formatBytes, formatCheck, modelsToFetch, SETUP_DONE } from "./setup.ts";
import { organize } from "./enrich/organize.ts";
import { installStartup, removeStartup } from "./startup.ts";
import { Indexer, startServer, writeToken } from "./serve.ts";
import { loadTestSet } from "./shared/testset.ts";
import { openDb } from "./db/index.ts";
import { EMBEDDINGGEMMA, HashEmbedder, LlamaEmbedder, type Embedder } from "./embed/index.ts";
import { processQueue, scan, stateCounts } from "./ingest/index.ts";
import { search, termWeights, type SearchOptions } from "./search/index.ts";
import { WorkerClient } from "./shared/worker.ts";

const HELP = `lsd — local-search daemon

Usage:
  lsd setup [--tier <tier>] [--yes]                 Check the install, pick models for this PC, download them,
                                                     start at logon. Safe to re-run.
  lsd hardware [--json]                              GPU, RAM and the model tier this PC gets
  lsd index [--roots a,b] [--exclude x,y] [--embedder gemma|hash]
                                                     Scan folders and index new or changed files
  lsd search "<query>" [-n 10] [--explain]          Hybrid keyword + vector + filename search
  lsd status                                         File counts by state
  lsd serve                                          Long-running: localhost API + background indexing
  lsd bench [--testset <file>] [--out <dir>] [--with-feedback] [--deep]
  lsd organize [--clusters]                          Receipt fields and categories now (--clusters: rebuild them)
                                                     Score the index against the test set
  lsd why "<query>" <path>                           Why a file did or didn't come back (terminal only)
  lsd testset suggest [--testset <file>]             Turn searches you opened results for into test entries
  lsd testset generate [-n 20] [--review]            A local LLM writes test searches (kept apart from hand-written ones)
  lsd startup install|remove                         Start lsd serve hidden at Windows logon

Options:
  --db <file>        Index file (default: ~/.local-search/index.sqlite)
  --embedder <name>  gemma (default; runs a model, use on the PC) or hash (no model, keyword-level)
  --ocr <engine>     auto (default), windows, rapidocr, tesseract, or none (skip OCR entirely)
  --exclude <names>  Extra folder names to skip anywhere, added to the built-in list
  --tier <tier>      Model tier for this command only (auto or a tier below; overrides config.yaml)
  --with-feedback    Let files opened for past searches boost results (bench ignores them by default)

Model tiers (models.tier in config.yaml; auto picks from the hardware at every start):
${TIER_NAMES.map((t) => `  ${t.padEnd(10)} ${TIER_SUMMARY[t]}`).join("\n")}

Settings (roots, excludeDirs, models, rerank, expand, port, deepSearch, hotkey, gpuBusyPercent,
pauseOnBattery) are read from ${CONFIG_PATH}.
`;

/**
 * The tier this run uses. With "auto" the hardware decides (and llama.cpp starts with the GPU if it
 * can); a tier set in config also fixes where models run, so "cpu" keeps them off the GPU.
 */
async function modelsForRun(cfg: DaemonConfig, embedder: string, tierFlag?: string): Promise<ResolvedModels> {
  if (embedder === "hash") return resolveModels({ tier: "minimal" }, null); // no models at all
  const models = { ...cfg.models, ...(tierFlag ? { tier: parseTier(tierFlag) } : {}) };
  if (models.tier === "auto") return resolveModels(models, await detectHardware());
  const m = resolveModels(models, null);
  await getSharedLlama(m.gpu);
  return m;
}

function parseTier(s: string): Tier | "auto" {
  if (s === "auto" || TIER_NAMES.includes(s as Tier)) return s as Tier | "auto";
  throw new Error(`--tier must be auto or one of ${TIER_NAMES.join(", ")}`);
}

async function ask(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return !/^n/i.test((await rl.question(`${question} [Y/n] `)).trim());
  } finally {
    rl.close();
  }
}

async function setup(values: { tier?: string; yes?: boolean }): Promise<void> {
  const cfg = loadDaemonConfig();
  const modelsDir = join(DATA_DIR, "models");
  console.log("1. Install check");
  const checks = await doctor();
  for (const c of checks) console.log(formatCheck(c));
  if (checks.some((c) => !c.ok)) {
    process.exitCode = 1;
    return console.log("\nFix the ✗ items above and run lsd setup again.");
  }

  console.log("\n2. Hardware and models");
  // --tier auto re-picks from the hardware; no flag keeps a tier chosen on an earlier run.
  const flag = values.tier ? parseTier(values.tier) : undefined;
  const forced = flag ? (flag === "auto" ? undefined : flag) : cfg.models.tier !== "auto" ? cfg.models.tier : undefined;
  const hw = await detectHardware();
  console.log(formatHardware(hw).replace(/^/gm, "  "));
  const choice = forced
    ? { tier: forced, reason: flag ? "--tier" : "kept from config.yaml; lsd setup --tier auto re-picks" }
    : await chooseTier(hw, modelsDir);
  console.log(`  Tier: ${choice.tier} (${choice.reason}): ${TIER_SUMMARY[choice.tier]}`);
  if ("fit" in choice && choice.fit) {
    const f = choice.fit;
    console.log(`  Organizer estimate: ${f.gpuLayers}/${f.totalLayers} layers on the GPU · ${formatBytes(f.vramBytes)} GPU memory`);
  }
  writeTier(choice.tier);
  console.log(`  Saved to ${CONFIG_PATH} (models.tier; set it to auto to re-pick at every start).`);

  console.log("\n3. Models");
  const override = cfg.models.organizer === "off" ? null : cfg.models.organizer;
  const list = modelsToFetch(choice.tier, cfg, modelsDir, override);
  const missing = list.filter((d) => !d.local);
  for (const d of list) console.log(`  ${d.local ? "✓" : "·"} ${d.uri.replace(/^hf:/, "")}`);
  if (missing.length) {
    const { readGgufFileInfo, GgufInsights, resolveModelFile } = await import("node-llama-cpp");
    let total = 0;
    for (const d of missing) {
      try {
        total += (await GgufInsights.from(await readGgufFileInfo(d.uri, { logWarnings: false }))).modelSize;
      } catch {
        /* size unknown: still downloadable */
      }
    }
    if (await ask(`  Download ${missing.length} model${missing.length > 1 ? "s" : ""}${total ? ` (about ${formatBytes(total)})` : ""} from Hugging Face now?`, !!values.yes)) {
      for (const d of missing) await resolveModelFile(d.uri, { directory: modelsDir, cli: true });
    } else console.log("  Skipped: models download on first use instead.");
  } else console.log("  All downloaded.");

  console.log("\n4. Folders");
  for (const r of cfg.roots) console.log(`  ${existsSync(r) ? "✓" : "· (missing)"} ${r}`);
  console.log(`  Change them with roots: [...] in ${CONFIG_PATH}`);

  console.log("\n5. Start at logon");
  let startupFile: string | null = null;
  if (await ask("  Start the daemon hidden at every logon?", !!values.yes)) {
    startupFile = installStartup(REPO_ROOT, DATA_DIR);
    console.log(`  Installed: ${startupFile}`);
  }
  console.log(SETUP_DONE(startupFile));
}

/** Reranker and expander, loaded only when switched on in the config. */
async function loadExtras(cfg: DaemonConfig): Promise<Pick<SearchOptions, "rerank" | "expand">> {
  const dir = join(DATA_DIR, "models");
  return {
    ...(cfg.rerank ? { rerank: await loadReranker(dir) } : {}),
    ...(cfg.expand ? { expand: await loadExpander(dir) } : {}),
  };
}

async function makeEmbedder(name: string): Promise<Embedder> {
  if (name === "hash") return new HashEmbedder();
  if (name === "gemma") return LlamaEmbedder.load({ ...EMBEDDINGGEMMA, modelsDir: join(DATA_DIR, "models") });
  throw new Error(`Unknown embedder ${name}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: "string" },
      roots: { type: "string" },
      exclude: { type: "string" },
      embedder: { type: "string", default: "gemma" },
      n: { type: "string", short: "n" },
      explain: { type: "boolean", default: false },
      testset: { type: "string" },
      out: { type: "string" },
      ocr: { type: "string", default: "auto" },
      "with-feedback": { type: "boolean", default: false },
      deep: { type: "boolean", default: false },
      clusters: { type: "boolean", default: false },
      review: { type: "boolean", default: false },
      tier: { type: "string" },
      yes: { type: "boolean", short: "y", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) return console.log(HELP);

  mkdirSync(DATA_DIR, { recursive: true });

  if (cmd === "startup") {
    const [action] = rest;
    if (action === "install") console.log(`Installed: ${installStartup(REPO_ROOT, DATA_DIR)}\nlsd serve starts at your next logon (log: ${join(DATA_DIR, "daemon.log")}).`);
    else if (action === "remove") console.log(removeStartup() ? "Removed." : "Not installed.");
    else throw new Error("Usage: lsd startup install|remove");
    return;
  }

  if (cmd === "setup") return setup(values);

  if (cmd === "hardware") {
    const hw = await detectHardware();
    const choice = pickTier(hw);
    const cfg = loadDaemonConfig();
    const inUse = resolveModels(cfg.models, hw);
    if (values.json) return console.log(JSON.stringify({ hardware: hw, picked: choice, inUse: { tier: inUse.tier, organizer: inUse.organizer, deepSearch: inUse.deepSearch } }, null, 2));
    console.log(formatHardware(hw));
    console.log(`This PC gets: ${choice.tier} (${choice.reason}): ${TIER_SUMMARY[choice.tier]}`);
    if (inUse.tier !== choice.tier) console.log(`In use: ${inUse.tier} (${inUse.reason})`);
    console.log(`Models: ${modelUris(inUse).map((u) => u.split("/").pop()).join(", ")}`);
    return;
  }

  const db = openDb(values.db ?? join(DATA_DIR, "index.sqlite"));
  // Commands that load models settle the tier first: it fixes GPU vs CPU before any model loads.
  const loadsModels = ["why", "index", "organize", "bench", "serve", "search"].includes(cmd) || (cmd === "testset" && rest[0] === "generate");
  const models = loadsModels ? await modelsForRun(loadDaemonConfig(), values.embedder!, values.tier) : resolveModels({ tier: "minimal" }, null);
  const modelsDir = join(DATA_DIR, "models");

  if (cmd === "why") {
    const [q, path] = rest;
    if (!q || !path) throw new Error('Usage: lsd why "<query>" <path>');
    const embedder = await makeEmbedder(values.embedder!);
    const r = await why(db, embedder, q, resolve(path));
    await embedder.close();
    if (!r.file) console.log("Not in the index (outside the roots, excluded, or not scanned yet).");
    else {
      console.log(`File: ${r.file.state} · ${r.file.kind}${r.file.skipReason ? ` · skipped: ${r.file.skipReason}` : ""}${r.file.error ? ` · error: ${r.file.error}` : ""}`);
      console.log(r.content ? `Text: ${r.content.chars} chars · ${r.content.words} words · ${r.content.chunks} chunks · ${r.content.extractor}` : "Text: none extracted");
      console.log(r.position ? `Ranked #${r.position} (score ${r.score}, top ${r.topScore})` : "Not retrieved by any list in the top 200.");
      if (r.trace) console.log(`Lists: ${JSON.stringify(r.trace)}`);
    }
    return;
  }

  if (cmd === "testset" && rest[0] === "generate") {
    const file = values.testset ?? join(DATA_DIR, "testset.json");
    const existing = existsSync(file) ? loadTestSet(file).queries : [];
    const want = Math.max(1, Math.min(200, Number(values.n ?? 20) || 20));
    const candidates = sampleForGeneration(db, { n: want, exclude: new Set(existing.flatMap((q) => q.expected)) });
    if (!candidates.length) return console.log("No files with enough readable content to write searches for.");
    const organizerUri = models.organizer;
    if (!organizerUri) throw new Error(`The ${models.tier} tier has no organizer model; set models.organizer in ${CONFIG_PATH} to use one.`);
    console.error(`Writing searches for ${candidates.length} files with ${organizerUri.split("/").pop()} (loads once)...`);
    const loader = new IdleLoader(() => openOrganizer(modelsDir, organizerUri));
    const org = await loader.get();
    const documents = (db.prepare("SELECT count(*) AS n FROM contents").get() as { n: number }).n;
    const isSpecific = makeSpecificityCheck((terms) => termWeights(db, terms), documents);
    const made = await generateTests(candidates, org.writeQuery, {
      isSpecific,
      onProgress: (d, k) => process.stderr.write(`\r  ${d}/${candidates.length} files · ${k} searches kept`),
    });
    process.stderr.write("\n");
    await loader.close();
    if (!existsSync(file)) writeFileSync(file, JSON.stringify({ queries: [] }, null, 2));
    let add: { q: string; path: string; from: "generated" | null }[] = made.map((m) => ({ ...m, from: "generated" }));
    if (values.review) {
      // Keep, rewrite in your own words (then it counts as hand-written), or skip each one.
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      add = [];
      try {
        for (const m of made) {
          const a = (await rl.question(`"${m.q}" → ${m.path}\n  [k]eep / [e]dit / [s]kip / [q]uit: `)).trim().toLowerCase();
          if (a === "q") break;
          if (a === "k") add.push({ ...m, from: "generated" });
          if (a === "e") {
            const own = (await rl.question("  your search: ")).trim();
            if (own) add.push({ q: own, path: m.path, from: null });
          }
        }
      } finally {
        rl.close();
      }
    }
    const handWritten = add.filter((a) => a.from === null).length;
    console.log(`Added ${appendTests(file, add)} to ${file} (${add.length - handWritten} generated, ${handWritten} rewritten by hand).`);
    return;
  }

  if (cmd === "testset" && rest[0] === "suggest") {
    const file = values.testset ?? join(DATA_DIR, "testset.json");
    const existing = existsSync(file) ? loadTestSet(file).queries : [];
    const all = suggestTests(db, existing);
    if (!all.length) return console.log("No new suggestions: open some results from the popup first.");
    if (!existsSync(file)) writeFileSync(file, JSON.stringify({ queries: [] }, null, 2));
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const keep: typeof all = [];
    try {
      for (const s of all) {
        const a = (await rl.question(`"${s.q}" → ${s.path} (opened ${s.opens}x). Add? [y/N/q] `)).trim().toLowerCase();
        if (a === "q") break;
        if (a === "y") keep.push(s);
      }
    } finally {
      rl.close();
    }
    console.log(`Added ${appendTests(file, keep)} to ${file}.`);
    return;
  }

  if (cmd === "status") {
    console.table(stateCounts(db));
    return;
  }

  if (cmd === "index") {
    const cfg = loadDaemonConfig();
    const roots = values.roots ? values.roots.split(",") : cfg.roots;
    const worker = new WorkerClient(defaultPython(), 60_000);
    const cloudCheck = process.platform === "win32" ? (paths: string[]) => worker.cloudCheck(paths) : undefined;
    const extra = values.exclude ? values.exclude.split(",").map((d) => d.trim()).filter(Boolean) : [];
    const s = await scan(db, { roots, excludeDirs: [...cfg.excludeDirs, ...extra], cloudCheck });
    console.error(`scan: ${s.seen} files · ${s.added} new · ${s.changed} changed · ${s.restored} restored · ${s.tombstoned} removed · ${s.skipped} skipped`);
    if (s.missingRoots.length) console.error(`missing folders (left untouched): ${s.missingRoots.join(", ")}`);
    const embedder = await makeEmbedder(values.embedder!);
    let n = 0;
    const r = await processQueue(db, {
      worker,
      embedder,
      ocr: values.ocr,
      onFile: () => {
        if (++n % 25 === 0) console.error(`  ${n} files processed`);
      },
    });
    console.error(`index: ${r.indexed} indexed · ${r.linked} duplicates linked · ${r.failed} failed · ${r.reembedded} chunks re-embedded`);
    await embedder.close();
    worker.close();
    return;
  }

  if (cmd === "organize") {
    const organizerUri = models.organizer;
    if (!organizerUri) console.error(`The ${models.tier} tier runs no organizer model: categories only, no receipt fields or named clusters.`);
    const embedder = await makeEmbedder(values.embedder!);
    const loader = organizerUri ? new IdleLoader(() => openOrganizer(modelsDir, organizerUri)) : null;
    const t0 = performance.now();
    const r = await organize({
      db,
      embedder,
      model: organizerUri ?? "none",
      organizer: loader ? () => loader.get() : null,
      forceClusters: values.clusters,
      log: (m) => console.error(m),
    });
    await loader?.close();
    await embedder.close();
    console.log(
      `organize: ${r.records} records · ${r.placed} documents placed · clusters ${r.clusters ? `kept ${r.clusters.kept}, named ${r.clusters.named}, removed ${r.clusters.removed}` : "not due"} · ${Math.round((performance.now() - t0) / 1000)} s`,
    );
    return;
  }

  if (cmd === "bench") {
    const t = loadTestSet(values.testset ?? join(DATA_DIR, "testset.json"));
    const embedder = await makeEmbedder(values.embedder!);
    let r = await bench(db, embedder, t, { withFeedback: values["with-feedback"] });
    if (values.deep) {
      // Search harder on every search, compared with the plain run above on the same index.
      const loader = deepSearch(modelsDir);
      const t0 = performance.now();
      const extra = { ...(await loader.get()), forceExpand: true };
      const loadMs = performance.now() - t0;
      const plain = r;
      r = compareDeep(await bench(db, embedder, t, { withFeedback: values["with-feedback"], deep: { extra, loadMs } }), plain);
      await loader.close();
      console.log(`plain: recall@5 ${Math.round(plain.recallAt5 * 1000) / 10}% · MRR ${plain.mrr} · p50 ${plain.latencyMs.p50} ms`);
    }
    await embedder.close();
    const dir = writeBench(r, values.out ?? join(REPO_ROOT, "reports"));
    console.log(`${r.deep ? "deep:  " : ""}recall@5 ${Math.round(r.recallAt5 * 1000) / 10}% · MRR ${r.mrr} · ${r.queries.inScope}/${r.queries.total} queries in scope · p50 ${r.latencyMs.p50} ms`);
    if (r.versusPlain) console.log(`ranks vs plain: better ${r.versusPlain.better} · worse ${r.versusPlain.worse} · same ${r.versusPlain.same}`);
    console.error(`Report: ${dir}`);
    return;
  }

  if (cmd === "serve") {
    const cfg = loadDaemonConfig();
    const log = (m: string) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
    const worker = new WorkerClient(defaultPython(), 60_000);
    log(`model tier: ${models.tier} (${models.reason}) · loading the embedder (kept loaded while serving)`);
    const embedder = await makeEmbedder(values.embedder!);
    const searchOpts = await loadExtras(cfg);
    // "Search harder" needs the reranker + expander: off in the minimal tier and with the hash embedder.
    const deepLoader = cfg.deepSearch && models.deepSearch ? deepSearch(modelsDir) : null;
    const deep = deepLoader
      ? async () => {
          if (!deepLoader.loaded) log("search harder: loading reranker and expander");
          return deepLoader.get();
        }
      : undefined;
    // The organize job (receipt fields, categories) runs after each indexing pass; its model loads
    // only when there is work and unloads after ten idle minutes. Without an organizer (minimal tier)
    // it still places documents in top-level categories. Off with the hash embedder (tests).
    const organizerUri = models.organizer;
    const organizerLoader = organizerUri ? new IdleLoader(() => openOrganizer(modelsDir, organizerUri)) : null;
    const afterIndex =
      values.embedder !== "hash"
        ? async (shouldStop: () => Promise<boolean>) => {
            try {
              const r = await organize({
                db,
                embedder,
                model: organizerUri ?? "none",
                organizer: organizerLoader ? () => organizerLoader.get() : null,
                shouldStop,
                log,
              });
              if (r.stopped) log("organize: paused (GPU busy or on battery)");
            } catch (e) {
              log(`organize error: ${(e as Error).message}`);
            }
          }
        : undefined;
    const indexer = new Indexer({
      db,
      worker,
      embedder,
      cfg,
      log,
      afterIndex,
      gpuPause: models.gpuPause,
      gpuBusyPercent: cfg.gpuBusyPercent,
      pauseOnBattery: cfg.pauseOnBattery,
      slice: models.indexSlice,
    });
    const token = writeToken();
    const popup = { roots: cfg.roots, hotkey: cfg.hotkey };
    const { server, port } = await startServer({ db, embedder, token, port: cfg.port, indexer, searchOpts, deep, popup, tier: models.tier });
    log(
      `listening on http://127.0.0.1:${port} · token in ${join(DATA_DIR, "token")} · rerank ${cfg.rerank ? "on" : "off"} · ` +
        `expand ${cfg.expand ? "on" : "off"} · search harder ${deep ? "on demand" : "off"}`,
    );
    indexer.start();
    const shutdown = async () => {
      indexer.stop();
      server.close();
      worker.close();
      await deepLoader?.close();
      await organizerLoader?.close();
      await embedder.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  if (cmd === "search") {
    const q = rest.join(" ");
    if (!q) throw new Error('Usage: lsd search "<query>"');
    const embedder = await makeEmbedder(values.embedder!);
    const extras = await loadExtras(loadDaemonConfig());
    const t0 = performance.now();
    const hits = await search(db, embedder, q, { limit: Number(values.n ?? 10), ...extras });
    const ms = Math.round(performance.now() - t0);
    hits.forEach((h, i) => {
      const dup = h.paths.length > 1 ? ` (+${h.paths.length - 1} duplicate${h.paths.length > 2 ? "s" : ""})` : "";
      console.log(`${i + 1}. ${h.paths[0]}${h.page ? ` p.${h.page}` : ""}${dup}`);
      if (h.snippet) console.log(`   ${h.snippet}`);
      if (values.explain) console.log(`   score ${h.score} ${JSON.stringify(h.trace)}`);
    });
    console.error(`${hits.length} results in ${ms} ms`);
    await embedder.close();
    return;
  }

  console.error(HELP);
  process.exitCode = 2;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
