// Content tree: seeded top-level categories, files placed by their mean chunk vector (no model call),
// and named sub-clusters inside each category. Clusters keep their id and name when their members
// barely change, so labels don't churn; only new clusters are named (by a local LLM).

import type { DB } from "../db/index.ts";
import type { Embedder } from "../embed/index.ts";

/** Top-level categories (code is not indexed in v1). Descriptions are what gets embedded. */
export const TOP_CATEGORIES: { label: string; description: string }[] = [
  { label: "finance", description: "purchases, receipts, bills, bank statements, warranties, subscriptions, budgets" },
  { label: "taxes", description: "tax returns, tax forms, tax slips, tuition and other tax receipts" },
  { label: "housing", description: "leases, rent, apartments, moving, landlords" },
  { label: "work", description: "jobs, clients, invoices sent, contracts, resumes, meetings" },
  { label: "school", description: "courses, lectures, assignments, exams, group projects" },
  { label: "travel", description: "flights, hotels, trips, passports, bookings" },
  { label: "art", description: "drawings, sketches, designs, wallpapers, creative work" },
  { label: "recipes", description: "cooking and baking recipes" },
  { label: "health", description: "doctors, prescriptions, lab results, vaccinations" },
  { label: "personal", description: "personal notes, journals, ideas, lists" },
];

/** Names a cluster from a few of its files; the 4B model in production, a stub in tests. */
export type NameClusterFn = (
  parent: string,
  samples: { name: string; snippet: string }[],
) => Promise<{ label: string; description: string } | null>;

/** JSON schema the naming model is constrained to. */
export const CLUSTER_NAME_SCHEMA = {
  type: "object",
  properties: { label: { type: "string" }, description: { type: "string" } },
  required: ["label", "description"],
} as const;

export function clusterPrompt(parent: string, samples: { name: string; snippet: string }[]): string {
  return [
    `These files are all in the "${parent}" category. Name what they have in common.`,
    "label: 1 to 4 lowercase words a person would search for (e.g. \"gym membership\", \"car insurance\").",
    "description: one short sentence.",
    "",
    ...samples.map((s) => `- ${s.name}: ${s.snippet.replace(/\s+/g, " ").slice(0, 160)}`),
  ].join("\n");
}

const fromBlob = (b: Buffer) => new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);

export function cosine(a: Float32Array, b: Float32Array): number {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}

/** Mean of a content's chunk vectors, or null without vectors. */
export function docVectors(db: DB): Map<string, Float32Array> {
  const hasVec = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chunk_vecs'").get();
  const out = new Map<string, Float32Array>();
  if (!hasVec) return out;
  const rows = db
    .prepare(
      `SELECT c.content_hash AS hash, v.embedding AS e FROM chunks c JOIN chunk_vecs v ON v.chunk_id = c.id
       WHERE EXISTS (SELECT 1 FROM files f WHERE f.content_hash = c.content_hash AND f.deleted_at IS NULL)`,
    )
    .all() as { hash: string; e: Buffer }[];
  const sums = new Map<string, { v: Float32Array; n: number }>();
  for (const r of rows) {
    const e = fromBlob(r.e);
    const s = sums.get(r.hash) ?? { v: new Float32Array(e.length), n: 0 };
    for (let i = 0; i < e.length; i++) s.v[i]! += e[i]!;
    s.n++;
    sums.set(r.hash, s);
  }
  for (const [h, s] of sums) out.set(h, s.v.map((x) => x / s.n));
  return out;
}

/** Make sure the top-level categories exist; returns label -> id. */
export function seedCategories(db: DB): Map<string, number> {
  // Look up before inserting: the table's UNIQUE(facet, parent_id, label) treats NULL parents as
  // distinct, so ON CONFLICT would never fire for top-level rows.
  const ins = db.prepare("INSERT INTO facet_values(facet, parent_id, label, description) VALUES ('content', NULL, ?, ?)");
  const get = db.prepare("SELECT id FROM facet_values WHERE facet = 'content' AND parent_id IS NULL AND label = ?");
  const ids = new Map<string, number>();
  for (const c of TOP_CATEGORIES) {
    const row = get.get(c.label) as { id: number } | undefined;
    ids.set(c.label, row ? row.id : Number(ins.run(c.label, c.description).lastInsertRowid));
  }
  return ids;
}

const categoryVecCache = new Map<string, Float32Array[]>();

/** Embedded top-level category descriptions, cached per embedder. */
export async function categoryVectors(embedder: Embedder): Promise<Float32Array[]> {
  const key = embedder.spec.model;
  let v = categoryVecCache.get(key);
  if (!v) {
    v = [];
    for (const c of TOP_CATEGORIES) v.push(await embedder.embedDocument(c.label, `${c.label}: ${c.description}`));
    categoryVecCache.set(key, v);
  }
  return v;
}

/** The top-level category nearest a vector, with how far ahead of the runner-up it is. */
export function nearestCategory(vec: Float32Array, cats: Float32Array[]): { index: number; score: number; margin: number } {
  const scores = cats.map((c) => cosine(vec, c));
  const order = scores.map((s, i) => [s, i] as const).sort((a, b) => b[0] - a[0]);
  return { index: order[0]![1], score: order[0]![0], margin: order[0]![0] - (order[1]?.[0] ?? 0) };
}

/** Below this similarity to its nearest category a document stays unplaced (measured: text-less photos score lower). */
export const MIN_PLACE_SCORE = 0.25;
/** Documents with fewer real words than this (not counting the image-metadata line) stay unplaced. */
export const MIN_PLACE_WORDS = 12;

/** The image-metadata page the worker appends ("JPEG photo image. 640x480 pixels, …"), if last. */
export const META_TAIL = /(?:^|\n\n)[A-Za-z]+(?: photo)? image(?: scan)?\. \d+x\d+ pixels[^]*$/;

/** Words of real content: the text without the image-metadata page. */
export function contentWords(text: string): number {
  return (text.replace(META_TAIL, "").match(/[\p{L}\p{N}]{2,}/gu) ?? []).length;
}

/** Live file ids per content hash. */
function filesByHash(db: DB): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const r of db.prepare("SELECT id, content_hash AS h FROM files WHERE deleted_at IS NULL AND content_hash IS NOT NULL").all() as {
    id: number;
    h: string;
  }[])
    out.set(r.h, [...(out.get(r.h) ?? []), r.id]);
  return out;
}

/** Place every indexed content in its nearest top-level category (replaces earlier placements). */
export async function assignTopCategories(db: DB, embedder: Embedder): Promise<Map<string, number>> {
  const ids = seedCategories(db);
  const cats = await categoryVectors(embedder);
  const docs = docVectors(db);
  const files = filesByHash(db);
  const textOf = db.prepare("SELECT text FROM contents WHERE hash = ?");
  const topIds = [...ids.values()];
  const placed = new Map<string, number>(); // hash -> top category id
  db.transaction(() => {
    db.prepare(
      `DELETE FROM file_facets WHERE source = 'cluster' AND facet_value_id IN (${topIds.map(() => "?").join(",")})`,
    ).run(...topIds);
    const put = db.prepare(
      "INSERT OR REPLACE INTO file_facets(file_id, facet_value_id, confidence, source) VALUES (?, ?, ?, 'cluster')",
    );
    for (const [hash, vec] of docs) {
      // Nothing to place by: photos with no readable text, very short notes, weak matches.
      if (contentWords((textOf.get(hash) as { text: string } | undefined)?.text ?? "") < MIN_PLACE_WORDS) continue;
      const best = nearestCategory(vec, cats);
      if (best.score < MIN_PLACE_SCORE) continue;
      const id = ids.get(TOP_CATEGORIES[best.index]!.label)!;
      placed.set(hash, id);
      for (const f of files.get(hash) ?? []) put.run(f, id, Math.round(best.score * 1000) / 1000);
    }
  })();
  return placed;
}

/** Deterministic k-means (farthest-point start) on unit vectors; returns a cluster index per item. */
export function kmeans(vecs: Float32Array[], k: number, rounds = 20): number[] {
  if (vecs.length <= k) return vecs.map((_, i) => i);
  const centers: Float32Array[] = [vecs[0]!];
  while (centers.length < k) {
    let far = 0, farD = -1;
    vecs.forEach((v, i) => {
      const d = 1 - Math.max(...centers.map((c) => cosine(v, c)));
      if (d > farD) [far, farD] = [i, d];
    });
    centers.push(vecs[far]!);
  }
  let assign = vecs.map(() => 0);
  for (let r = 0; r < rounds; r++) {
    const next = vecs.map((v) => {
      let best = 0, bestS = -Infinity;
      centers.forEach((c, j) => {
        const s = cosine(v, c);
        if (s > bestS) [best, bestS] = [j, s];
      });
      return best;
    });
    const same = next.every((a, i) => a === assign[i]);
    assign = next;
    for (let j = 0; j < k; j++) {
      const members = vecs.filter((_, i) => assign[i] === j);
      if (!members.length) continue;
      const c = new Float32Array(members[0]!.length);
      for (const m of members) for (let i = 0; i < c.length; i++) c[i]! += m[i]!;
      centers[j] = c;
    }
    if (same && r > 0) break;
  }
  return assign;
}

const jaccard = (a: Set<number>, b: Set<number>) => {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter || 1);
};

/**
 * Rebuild the named sub-clusters inside each top-level category. A new cluster that shares at
 * least half its files with an existing one keeps that cluster's id and name; only genuinely new
 * clusters are named. Categories with fewer than `minFiles` documents get no sub-clusters.
 */
export async function rebuildClusters(
  db: DB,
  placed: Map<string, number>,
  name: NameClusterFn,
  opts: { minFiles?: number; maxClusters?: number; shouldStop?: () => Promise<boolean> } = {},
): Promise<{ kept: number; named: number; removed: number }> {
  const minFiles = opts.minFiles ?? 6;
  const docs = docVectors(db);
  const files = filesByHash(db);
  const tops = db.prepare("SELECT id, label FROM facet_values WHERE facet = 'content' AND parent_id IS NULL").all() as { id: number; label: string }[];
  const firstPath = db.prepare("SELECT path FROM files WHERE content_hash = ? AND deleted_at IS NULL ORDER BY length(path) LIMIT 1");
  const firstChunk = db.prepare("SELECT text FROM chunks WHERE content_hash = ? ORDER BY seq LIMIT 1");
  let kept = 0, named = 0, removed = 0;

  for (const top of tops) {
    const hashes = [...placed].filter(([, id]) => id === top.id).map(([h]) => h).filter((h) => docs.has(h));
    const old = db.prepare("SELECT id, label FROM facet_values WHERE parent_id = ?").all(top.id) as { id: number; label: string }[];
    const oldMembers = new Map(
      old.map((o) => [
        o.id,
        new Set((db.prepare("SELECT file_id FROM file_facets WHERE facet_value_id = ?").all(o.id) as { file_id: number }[]).map((r) => r.file_id)),
      ]),
    );
    const usedOld = new Set<number>();
    const newClusters: { members: Set<number>; hashes: string[]; id?: number }[] = [];
    if (hashes.length >= minFiles) {
      const k = Math.max(2, Math.min(opts.maxClusters ?? 6, Math.round(Math.sqrt(hashes.length / 2))));
      const assign = kmeans(hashes.map((h) => docs.get(h)!), k);
      for (let j = 0; j < k; j++) {
        const hs = hashes.filter((_, i) => assign[i] === j);
        if (hs.length < 2) continue;
        newClusters.push({ hashes: hs, members: new Set(hs.flatMap((h) => files.get(h) ?? [])) });
      }
    }
    for (const c of newClusters) {
      let best: number | undefined, bestJ = 0.5;
      for (const [id, m] of oldMembers) {
        if (usedOld.has(id)) continue;
        const j = jaccard(c.members, m);
        if (j >= bestJ) [best, bestJ] = [id, j];
      }
      if (best !== undefined) {
        c.id = best;
        usedOld.add(best);
        kept++;
        continue;
      }
      if (await opts.shouldStop?.()) break;
      const samples = c.hashes.slice(0, 8).map((h) => ({
        name: ((firstPath.get(h) as { path: string } | undefined)?.path ?? "").split(/[\\/]/).pop() ?? "",
        snippet: (firstChunk.get(h) as { text: string } | undefined)?.text ?? "",
      }));
      const n = await name(top.label, samples);
      const label = n?.label.trim().toLowerCase().slice(0, 40);
      if (!label) continue;
      const exists = db.prepare("SELECT id FROM facet_values WHERE facet = 'content' AND parent_id = ? AND label = ?").get(top.id, label) as
        | { id: number }
        | undefined;
      c.id =
        exists?.id ??
        Number(
          db
            .prepare("INSERT INTO facet_values(facet, parent_id, label, description) VALUES ('content', ?, ?, ?)")
            .run(top.id, label, (n?.description ?? "").slice(0, 200)).lastInsertRowid,
        );
      usedOld.add(c.id);
      named++;
    }
    db.transaction(() => {
      for (const o of old) {
        if (usedOld.has(o.id)) continue;
        db.prepare("DELETE FROM facet_values WHERE id = ?").run(o.id); // cascades its file_facets
        removed++;
      }
      const put = db.prepare("INSERT OR REPLACE INTO file_facets(file_id, facet_value_id, confidence, source) VALUES (?, ?, 1.0, 'cluster')");
      for (const c of newClusters) {
        if (c.id === undefined) continue;
        db.prepare("DELETE FROM file_facets WHERE facet_value_id = ? AND source = 'cluster'").run(c.id);
        for (const f of c.members) put.run(f, c.id);
      }
    })();
  }
  return { kept, named, removed };
}

/** Category and cluster labels with the live files in each, for search. */
export function categoryMembers(db: DB): { id: number; label: string; parent: number | null; files: number[] }[] {
  const rows = db
    .prepare(
      `SELECT v.id, v.label, v.parent_id AS parent, ff.file_id AS file FROM facet_values v
       JOIN file_facets ff ON ff.facet_value_id = v.id
       JOIN files f ON f.id = ff.file_id AND f.deleted_at IS NULL
       WHERE v.facet = 'content'`,
    )
    .all() as { id: number; label: string; parent: number | null; file: number }[];
  const out = new Map<number, { id: number; label: string; parent: number | null; files: number[] }>();
  for (const r of rows) {
    const c = out.get(r.id) ?? { id: r.id, label: r.label, parent: r.parent, files: [] };
    c.files.push(r.file);
    out.set(r.id, c);
  }
  return [...out.values()];
}
