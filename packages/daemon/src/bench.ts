import { mkdirSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { join, normalize } from "node:path";
import type { DB } from "./db/index.ts";
import type { Embedder } from "./embed/index.ts";
import { stateCounts } from "./ingest/index.ts";
import { search, type SearchOptions } from "./search/index.ts";
import { scoreRankings, type TestSet } from "./shared/testset.ts";

export interface BenchResult {
  createdAt: string;
  machine: { platform: string; release: string; arch: string; cpu: string };
  embedder: string;
  /** Whether files opened for past searches were allowed to boost results. */
  withFeedback: boolean;
  /** Search harder (expansion + rerank on every search), and how long its models took to load. */
  deep?: { loadMs: number };
  /** With --deep: the plain run on the same index, and how each search's rank moved against it. */
  versusPlain?: { recallAt5: number; mrr: number; p50: number; better: number; worse: number; same: number };
  index: { states: Record<string, number>; chunks: number; feedback: number };
  queries: { total: number; inScope: number; outOfScope: number };
  recallAt5: number;
  mrr: number;
  /**
   * The same scores split by where each search came from. Judge --with-feedback on "written" only:
   * "opened" searches were made from an open, which the feedback boost then rewards.
   */
  bySource: Record<"written" | "opened" | "generated", { n: number; recallAt5: number; mrr: number }>;
  latencyMs: { p50: number; p95: number; max: number };
  /** Per in-scope query: rank of the first expected file (null = not in top 10). No query text. */
  perQuery: { hitAt: number | null; needs?: string; from?: string; ms: number }[];
}

const q = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]!;
};

/**
 * Score the live index against a test set. Only queries whose expected file is indexed count
 * ("in scope"), so a one-folder index can be benched against the full test set.
 */
export async function bench(
  db: DB,
  embedder: Embedder,
  testset: TestSet,
  opts: { withFeedback?: boolean; deep?: { extra: Pick<SearchOptions, "rerank" | "expand" | "forceExpand">; loadMs: number } } = {},
): Promise<BenchResult> {
  const withFeedback = opts.withFeedback ?? false;
  const live = db.prepare("SELECT 1 FROM files WHERE path = ? AND deleted_at IS NULL AND state IN ('indexed', 'enriched')");
  const key = (p: string) => normalize(p).normalize("NFC");
  const inScope = testset.queries.filter((t) => t.expected.some((e) => live.get(key(e))));

  const rankings: string[][] = [];
  const times: number[] = [];
  for (const t of inScope) {
    const t0 = performance.now();
    const hits = await search(db, embedder, t.q, { limit: 10, useFeedback: withFeedback, ...opts.deep?.extra });
    times.push(performance.now() - t0);
    rankings.push(hits.flatMap((h) => h.paths));
  }
  // Rank is by result position, so collapse duplicate paths back to their hit's position.
  const byHit = inScope.map((_, i) => rankings[i]!);
  const s = scoreRankings(inScope, byHit);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  const part = (from: "written" | "opened" | "generated") => {
    const idx = inScope.map((t, i) => ((t.from ?? "written") === from ? i : -1)).filter((i) => i >= 0);
    const ps = scoreRankings(idx.map((i) => inScope[i]!), idx.map((i) => byHit[i]!));
    return { n: idx.length, recallAt5: idx.length ? r3(ps.recallAtK) : NaN, mrr: idx.length ? r3(ps.mrr) : NaN };
  };

  return {
    createdAt: new Date().toISOString(),
    machine: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model ?? "unknown" },
    embedder: embedder.spec.model,
    withFeedback,
    ...(opts.deep ? { deep: { loadMs: Math.round(opts.deep.loadMs) } } : {}),
    index: {
      states: stateCounts(db),
      chunks: (db.prepare("SELECT count(*) AS n FROM chunks").get() as { n: number }).n,
      feedback: (db.prepare("SELECT count(*) AS n FROM feedback WHERE action IN ('open', 'open_folder')").get() as { n: number }).n,
    },
    queries: { total: testset.queries.length, inScope: inScope.length, outOfScope: testset.queries.length - inScope.length },
    recallAt5: r3(s.recallAtK),
    mrr: r3(s.mrr),
    bySource: { written: part("written"), opened: part("opened"), generated: part("generated") },
    latencyMs: { p50: Math.round(q(times, 0.5)), p95: Math.round(q(times, 0.95)), max: Math.round(Math.max(0, ...times)) },
    perQuery: s.perQuery.map((p, i) => ({ ...p, ...(inScope[i]!.from ? { from: inScope[i]!.from } : {}), ms: Math.round(times[i]!) })),
  };
}

export function writeBench(r: BenchResult, outDir: string): string {
  const dir = join(outDir, `${r.createdAt.replace(/[:.]/g, "-").slice(0, 19)}-bench`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bench.json"), JSON.stringify(r, null, 2));
  const md = [
    `# Bench — ${r.createdAt.slice(0, 16).replace("T", " ")}`,
    "",
    `${r.machine.platform} ${r.machine.release} · ${r.machine.cpu} · embedder ${r.embedder}`,
    "",
    `- Queries in scope: ${r.queries.inScope} of ${r.queries.total} (the rest point at files not in this index)`,
    `- **recall@5: ${Math.round(r.recallAt5 * 1000) / 10}%** · MRR ${r.mrr}`,
    ...(["written", "opened", "generated"] as const)
      .filter((k) => r.bySource[k]?.n > 0)
      .map((k) => {
        const b = r.bySource[k];
        const label =
          k === "written"
            ? "Written by hand"
            : k === "opened"
              ? "Made from opens (lsd testset suggest)"
              : "Generated by a local LLM (lsd testset generate; not for the quality bar)";
        return `- ${label}: ${b.n} · recall@5 ${Math.round(b.recallAt5 * 1000) / 10}% · MRR ${b.mrr}`;
      }),
    ...(r.withFeedback && r.bySource.opened.n
      ? ["- With feedback on, compare the hand-written line only: searches made from opens are boosted by the open they came from."]
      : []),
    `- Latency: p50 ${r.latencyMs.p50} ms · p95 ${r.latencyMs.p95} ms · max ${r.latencyMs.max} ms`,
    `- Index: ${JSON.stringify(r.index.states)} · ${r.index.chunks} chunks · ${r.index.feedback} opens recorded`,
    `- Feedback boost: ${r.withFeedback ? "on (--with-feedback)" : "off"}`,
    ...(r.deep && r.versusPlain
      ? [
          `- **Search harder** on every search (models loaded in ${r.deep.loadMs} ms, not counted in latency). ` +
            `Plain on the same index: recall@5 ${Math.round(r.versusPlain.recallAt5 * 1000) / 10}% · MRR ${r.versusPlain.mrr} · p50 ${r.versusPlain.p50} ms. ` +
            `Searches ranked better ${r.versusPlain.better} · worse ${r.versusPlain.worse} · same ${r.versusPlain.same}.`,
        ]
      : []),
    "",
    "Aggregate numbers only: no queries, file names or paths.",
  ].join("\n");
  writeFileSync(join(dir, "summary.md"), md + "\n");
  return dir;
}

/** Attach a plain run to a deep one: aggregate scores plus how many searches moved up or down. */
export function compareDeep(deep: BenchResult, plain: BenchResult): BenchResult {
  const rank = (h: number | null) => h ?? 99;
  let better = 0, worse = 0, same = 0;
  deep.perQuery.forEach((d, i) => {
    const p = plain.perQuery[i];
    if (!p) return;
    if (rank(d.hitAt) < rank(p.hitAt)) better++;
    else if (rank(d.hitAt) > rank(p.hitAt)) worse++;
    else same++;
  });
  return { ...deep, versusPlain: { recallAt5: plain.recallAt5, mrr: plain.mrr, p50: plain.latencyMs.p50, better, worse, same } };
}
