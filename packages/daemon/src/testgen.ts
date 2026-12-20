// `lsd testset generate`: a local LLM writes test searches for sampled files, the way a person would
// half-remember them. Generated searches grade the system with its own kind of model, so they are
// marked `from: "generated"` and bench reports them apart: coverage and regression checks, never the
// quality bar. Searches that echo the file's name or opening words are rejected and retried.

import { basename, dirname } from "node:path";
import type { DB } from "./db/index.ts";
import { contentWords, META_TAIL } from "./enrich/categories.ts";
import { matchesPart, nameParts, queryTerms, stem, STOPWORDS, words } from "./shared/text.ts";

export interface GenCandidate {
  fileId: number;
  path: string;
  kind: string;
  mtime: number;
  text: string;
}

/** Writes one search for a prompt (the 4B model in production, a stub in tests); attempt 0, 1, 2. */
export type WriteQueryFn = (prompt: string, attempt: number) => Promise<string | null>;

/** JSON schema the generating model is constrained to. */
export const QUERY_SCHEMA = { type: "object", properties: { query: { type: "string" } }, required: ["query"] } as const;

/** Small deterministic PRNG, so the same seed samples the same files. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/**
 * Files to write searches for: indexed, with enough readable content to describe (photos with no
 * text can't be described without a vision model), not already in the test set, one per content.
 * Spread across kinds and folders round-robin, with at least `minImages` images when there are any.
 */
export function sampleForGeneration(
  db: DB,
  opts: { n: number; exclude?: Set<string>; minImages?: number; seed?: number },
): GenCandidate[] {
  const rows = db
    .prepare(
      `SELECT f.id AS fileId, f.path, f.kind, f.mtime, f.content_hash AS hash, c.text FROM files f
       JOIN contents c ON c.hash = f.content_hash
       WHERE f.deleted_at IS NULL AND f.state IN ('indexed', 'enriched') AND f.kind IN ('document', 'text', 'image')
       ORDER BY f.id`,
    )
    .all() as (GenCandidate & { hash: string })[];
  const seenHash = new Set<string>();
  const pool = rows.filter((r) => {
    if (opts.exclude?.has(r.path) || seenHash.has(r.hash)) return false;
    if (contentWords(r.text) < (r.kind === "image" ? 6 : 12)) return false;
    seenHash.add(r.hash);
    return true;
  });
  const rand = rng(opts.seed ?? 7);
  const groups = new Map<string, GenCandidate[]>();
  for (const r of pool) {
    const key = `${r.kind}|${basename(dirname(r.path))}`;
    groups.set(key, [...(groups.get(key) ?? []), { fileId: r.fileId, path: r.path, kind: r.kind, mtime: r.mtime, text: r.text }]);
  }
  for (const g of groups.values()) g.sort(() => rand() - 0.5);
  const keys = [...groups.keys()].sort(() => rand() - 0.5);
  const out: GenCandidate[] = [];
  const take = (pred: (k: string) => boolean, limit: number) => {
    let progressed = true;
    while (out.length < limit && progressed) {
      progressed = false;
      for (const k of keys.filter(pred)) {
        const next = groups.get(k)!.shift();
        if (!next) continue;
        out.push(next);
        progressed = true;
        if (out.length >= limit) break;
      }
    }
  };
  take((k) => k.startsWith("image|"), Math.min(opts.minImages ?? 5, opts.n));
  take(() => true, opts.n);
  return out;
}

/**
 * Worked examples: small models follow these far better than instructions. Invented, and not taken
 * from any test set, so they can't leak into a score.
 */
const EXAMPLES = [
  ["a document", "DR. PATEL FAMILY DENTAL - Cleaning and x-rays - Patient balance $210.00", "dentist bill from last fall"],
  ["a document", "Lease renewal agreement, Unit 4B, monthly rent $1,600, term 12 months", "the apartment renewal paperwork"],
  ["a text note", "BIOL 101 lab report: photosynthesis rate vs light intensity, results table", "my bio lab write-up"],
  ["an image (photo or screenshot)", "Premium plan - payment failed - update your card to keep listening", "screenshot of the failed music payment"],
];

/**
 * Prompt for one search: worked examples, then what kind of file, roughly when, and the start of
 * its content.
 */
export function queryPrompt(c: GenCandidate): string {
  const when = new Date(c.mtime).toLocaleString("en-US", { month: "long", year: "numeric" });
  const kind = c.kind === "image" ? "an image (photo or screenshot)" : c.kind === "text" ? "a text note" : "a document";
  return [
    "Someone is looking for a file on their own computer, weeks after they last saw it. They don't",
    "remember its name or exact words, only roughly what it was. Write the short search they would type:",
    "3 to 7 lowercase everyday words saying what kind of thing it is and what it was for. Never copy",
    "names, numbers, codes or unusual words from the file. Examples:",
    ...EXAMPLES.map(([k, t, q]) => `- ${k}: "${t}" -> ${q}`),
    "",
    `Now this file. It is ${kind}, last changed in ${when}. It starts:`,
    c.text.replace(META_TAIL, "").replace(/\s+/g, " ").slice(0, 800),
  ].join("\n");
}

/** Words of a search that the file gives away: in its name, or in its first 200 characters. */
export function copiedWords(q: string, c: Pick<GenCandidate, "path" | "text">): string[] {
  const nameP = nameParts(basename(c.path).replace(/\.[^.]+$/, ""));
  const head = new Set(words(c.text.slice(0, 200)).map(stem));
  return [...new Set(words(q))].filter(
    (w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w) && (matchesPart(stem(w), nameP) || head.has(stem(w))),
  );
}

/**
 * Second step: rewrite a search that copied the file, without the given words. A narrow rewrite is
 * something small models do well, unlike "be vague" from scratch.
 */
export function rewritePrompt(q: string, banned: string[]): string {
  return [
    "Rewrite this search so it says the same thing in vaguer, everyday words, the way someone who",
    "forgot the details would type it. 3 to 7 lowercase words. Drop names and numbers.",
    `Do not use any of these words: ${banned.join(", ")}.`,
    'Example: "maple dental cleaning invoice 210" without maple, dental, cleaning -> "dentist bill"',
    "",
    `Search: ${q}`,
  ].join("\n");
}

/**
 * Does a search echo the file instead of describing it? True when a distinctive query word (4+
 * letters) is in the file name, when two or more are in its first 200 characters, or when a
 * number or code from the query appears in the text. Echoes make searches too easy to find.
 */
export function echoes(q: string, c: Pick<GenCandidate, "path" | "text">): boolean {
  const terms = queryTerms(q).filter((t) => t.length >= 4);
  const nameP = nameParts(basename(c.path).replace(/\.[^.]+$/, ""));
  if (terms.some((t) => matchesPart(t, nameP))) return true;
  const head = new Set(words(c.text.slice(0, 200)).map(stem));
  if (terms.filter((t) => head.has(t)).length >= 2) return true;
  const codes = q.match(/\b[\p{L}\p{N}]*\d[\p{L}\p{N}]*\b/gu) ?? [];
  return codes.some((x) => x.length >= 3 && c.text.toLowerCase().includes(x.toLowerCase()));
}

/** Clean a model's search: lowercase words only, 3 to 8 of them, or null. */
export function cleanQuery(raw: string | null): string | null {
  if (!raw) return null;
  const w = raw.toLowerCase().replace(/[^\p{L}\p{N}$.' -]/gu, " ").trim().split(/\s+/).filter(Boolean);
  return w.length >= 3 && w.length <= 8 ? w.join(" ") : null;
}

/** Write a search per candidate, retrying echoes; candidates whose every try echoes are skipped. */
export async function generateTests(
  candidates: GenCandidate[],
  write: WriteQueryFn,
  opts: { attempts?: number; onProgress?: (done: number, kept: number) => void } = {},
): Promise<{ q: string; path: string }[]> {
  const out: { q: string; path: string }[] = [];
  let done = 0;
  for (const c of candidates) {
    // Describe first; if that copies the file, rewrite it without the copied words.
    let last: string | null = null;
    for (let a = 0; a < (opts.attempts ?? 3); a++) {
      const banned = last ? copiedWords(last, c) : [];
      const prompt = last && banned.length ? rewritePrompt(last, banned) : queryPrompt(c);
      const raw = await write(prompt, a);
      const q = cleanQuery(raw);
      if (q && !echoes(q, c)) {
        out.push({ q, path: c.path });
        break;
      }
      if (raw) last = raw.toLowerCase().slice(0, 120);
    }
    opts.onProgress?.(++done, out.length);
  }
  return out;
}
