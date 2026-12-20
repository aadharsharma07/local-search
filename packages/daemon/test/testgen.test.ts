import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.ts";
import { appendTests } from "../src/diagnose.ts";
import { cleanQuery, copiedWords, echoes, generateTests, queryPrompt, rewritePrompt, sampleForGeneration } from "../src/testgen.ts";

type DB = ReturnType<typeof openDb>;
const long = (s: string) => `${s} ${"plus several more ordinary words to reach the minimum length needed here".repeat(1)}`;

function file(db: DB, path: string, kind: string, text: string, hash = `h:${path}`) {
  db.prepare("INSERT OR IGNORE INTO contents(hash, text, extractor, extracted_at) VALUES (?, ?, 't', 0)").run(hash, text);
  db.prepare(
    "INSERT INTO files(path, content_hash, size, mtime, ext, kind, state, first_seen) VALUES (?, ?, 1, ?, '.x', ?, 'indexed', 0)",
  ).run(path, hash, Date.UTC(2026, 2, 10), kind);
}

describe("echo check", () => {
  const c = { path: "/d/Maple_Fitness_dues_March.pdf", text: "MAPLE LEAF FITNESS CLUB monthly dues member 20817 amount 54.99" };
  it("rejects searches that copy the name, the opening words, or a number", () => {
    expect(echoes("maple dues from march", c)).toBe(true); // name words
    expect(echoes("leaf club payment", c)).toBe(true); // two opening words
    expect(echoes("member 20817 payment", c)).toBe(true); // a number from the text
  });
  it("accepts a description in everyday words", () => {
    expect(echoes("gym membership payment from spring", c)).toBe(false);
  });
});

describe("query cleanup", () => {
  it("keeps 3 to 8 lowercase words", () => {
    expect(cleanQuery("  Gym Membership Receipt! ")).toBe("gym membership receipt");
    expect(cleanQuery("receipt")).toBeNull();
    expect(cleanQuery("one two three four five six seven eight nine")).toBeNull();
    expect(cleanQuery(null)).toBeNull();
  });
});

describe("sampling", () => {
  it("needs readable content, skips what the test set has, collapses duplicates, includes images", () => {
    const db = openDb(":memory:");
    file(db, "/a/notes.md", "text", long("garden plan tomatoes"));
    file(db, "/a/copy-of-notes.md", "text", "", "h:/a/notes.md"); // duplicate content
    file(db, "/a/short.md", "text", "too short");
    file(db, "/b/in-testset.pdf", "document", long("lease agreement"));
    file(db, "/p/shot.png", "image", "Booking confirmed flight to Lisbon seat 23A\n\nPNG image. 1100x700 pixels, landscape");
    file(db, "/p/photo.jpg", "image", "JPEG photo image. 640x480 pixels, landscape. camera Google Pixel 8");
    const got = sampleForGeneration(db, { n: 10, exclude: new Set(["/b/in-testset.pdf"]), minImages: 5 });
    expect(got.map((g) => g.path).sort()).toEqual(["/a/notes.md", "/p/shot.png"]);
    expect(got[0]!.path).toBe("/p/shot.png"); // images first, up to minImages
  });

  it("the prompt leaves out the image-metadata line", () => {
    const p = queryPrompt({ fileId: 1, path: "/p/s.png", kind: "image", mtime: Date.UTC(2026, 4, 3), text: "Flight booking\n\nPNG image. 10x10 pixels, square" });
    expect(p).toContain("Flight booking");
    expect(p).not.toContain("pixels");
    expect(p).toContain("an image");
  });
});

describe("generation", () => {
  it("rewrites a search that copied the file without the copied words, and skips hopeless files", async () => {
    const cands = [
      { fileId: 1, path: "/d/hollis_invoice.pdf", kind: "document", mtime: 0, text: long("invoice for bakery logo work") },
      { fileId: 2, path: "/d/stuck.pdf", kind: "document", mtime: 0, text: long("anything") },
    ];
    const prompts: string[] = [];
    const write = async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.startsWith("Rewrite")) return prompt.includes("hollis") ? "bill i sent a cafe" : "stuck stuck stuck";
      return prompt.includes("bakery logo") ? "hollis invoice for bakery logo" : "stuck stuck stuck";
    };
    const out = await generateTests(cands, write);
    expect(out).toEqual([{ q: "bill i sent a cafe", path: "/d/hollis_invoice.pdf" }]);
    expect(prompts[1]).toContain("Do not use any of these words: hollis, invoice, bakery, logo.");
    expect(prompts).toHaveLength(5); // 2 for the first file, 3 for the hopeless one
  });

  it("names the words a search copied from the file name or its opening", () => {
    const c = { path: "/d/Maple_Fitness_dues.png", text: "MAPLE LEAF FITNESS CLUB monthly dues member 20817" };
    expect(copiedWords("maple leaf fitness club monthly dues 20817", c)).toEqual(["maple", "leaf", "fitness", "club", "monthly", "dues"]);
    expect(rewritePrompt("maple dues", ["maple", "dues"])).toContain("Do not use any of these words: maple, dues.");
  });

  it("saves kept searches as generated and rewritten ones as hand-written", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ls-gen-")), "t.json");
    writeFileSync(f, JSON.stringify({ queries: [] }));
    appendTests(f, [
      { q: "bill i sent a cafe", path: "/d/a.pdf", from: "generated" },
      { q: "the bakery invoice", path: "/d/a.pdf", from: null },
    ]);
    const q = (JSON.parse(readFileSync(f, "utf8")) as { queries: { q: string; from?: string }[] }).queries;
    expect(q).toEqual([
      { q: "bill i sent a cafe", expected: ["/d/a.pdf"], from: "generated" },
      { q: "the bakery invoice", expected: ["/d/a.pdf"] },
    ]);
  });
});
