// Receipt fields, category tree and the organize job, model-free: HashEmbedder vectors and stub
// functions in place of the 4B model.
import { describe, expect, it } from "vitest";
import { ensureVectorTable, openDb } from "../src/db/index.ts";
import { HashEmbedder } from "../src/embed/index.ts";
import type { Organizer } from "../src/embed/extras.ts";
import { assignTopCategories, contentWords, kmeans, rebuildClusters, seedCategories, TOP_CATEGORIES } from "../src/enrich/categories.ts";
import { organize } from "../src/enrich/organize.ts";
import { isRecordCandidate, normalizeRecord, pendingRecords, saveRecord } from "../src/enrich/records.ts";
import { search } from "../src/search/index.ts";

type DB = ReturnType<typeof openDb>;
const embedder = new HashEmbedder();

async function doc(db: DB, path: string, text: string) {
  ensureVectorTable(db, embedder.spec);
  const hash = `h:${path}`;
  db.prepare("INSERT INTO contents(hash, text, extractor, extracted_at) VALUES (?, ?, 't', 0)").run(hash, text);
  const { lastInsertRowid } = db.prepare("INSERT INTO chunks(content_hash, seq, pos, text) VALUES (?, 0, 0, ?)").run(hash, text);
  db.prepare("INSERT INTO chunk_vecs(chunk_id, embedding) VALUES (?, ?)").run(BigInt(lastInsertRowid), await embedder.embedDocument("", text));
  db.prepare(
    "INSERT INTO files(path, content_hash, size, mtime, ext, kind, state, first_seen) VALUES (?, ?, 1, 0, '.pdf', 'document', 'indexed', 0)",
  ).run(path, hash);
  return hash;
}

const RECEIPT = "NORTHWIND TOOLS\n2026-03-11\nCordless drill 129.00\nSubtotal 129.00 HST 16.77\nTOTAL $145.77";
const stubOrganizer = (calls: string[]): Organizer => ({
  model: "stub-4b",
  extractRecord: async (text) => {
    calls.push("record");
    return text.includes("NORTHWIND")
      ? { type: "Receipt", vendor: "Northwind Tools", date: "2026-03-11", total: 145.77, currency: "CAD" }
      : null;
  },
  nameCluster: async (parent) => {
    calls.push(`name:${parent}`);
    return { label: `${parent} group ${calls.length}`, description: "" };
  },
  writeQuery: async () => null,
});

describe("receipt fields", () => {
  it("picks candidates by money plus receipt words only", () => {
    expect(isRecordCandidate(RECEIPT)).toBe(true);
    expect(isRecordCandidate("Meeting notes: total agreement on the plan")).toBe(false); // no amount
    expect(isRecordCandidate("Population grew 12.50 percent")).toBe(false); // amount, no receipt words
  });

  it("cleans model output", () => {
    expect(normalizeRecord({ type: "Receipt", vendor: "  Acme  ", date: "2026-13-40", total: 12.345, currency: "cad" })).toEqual({
      type: "Receipt", vendor: "Acme", date: "", total: 12.35, currency: "CAD",
    });
    expect(normalizeRecord({ type: "Weird" })?.type).toBe("Other");
    expect(normalizeRecord("nope")).toBeNull();
    // A currency the document never names is a guess: dropped.
    expect(normalizeRecord({ type: "Receipt", vendor: "A", date: "", total: 1, currency: "USD" }, "TOTAL $1.00")?.currency).toBe("");
    expect(normalizeRecord({ type: "Receipt", vendor: "A", date: "", total: 1, currency: "CAD" }, "Total 1.00 CAD")?.currency).toBe("CAD");
    // A date whose year the document never writes is made up: dropped.
    const dated = (text: string) => normalizeRecord({ type: "Invoice", vendor: "A", date: "2023-05-07", total: 1, currency: "" }, text)?.date;
    expect(dated("Invoice issued May 2026, due on receipt")).toBe("");
    expect(dated("Invoice date: 2023-05-07")).toBe("2023-05-07");
    expect(dated("Date 07/05/23")).toBe("2023-05-07");
  });

  it("stores a record and fills a missing content date from it", async () => {
    const db = openDb(":memory:");
    const h = await doc(db, "/r/scan.pdf", RECEIPT);
    expect(pendingRecords(db, "m").map((r) => r.hash)).toEqual([h]);
    saveRecord(db, h, { type: "Receipt", vendor: "Northwind Tools", date: "2026-03-11", total: 145.77, currency: "CAD" }, "m");
    expect(pendingRecords(db, "m")).toEqual([]);
    expect(pendingRecords(db, "other-model")).toHaveLength(1); // a new model redoes records
    const d = (db.prepare("SELECT content_date AS d FROM contents WHERE hash = ?").get(h) as { d: number }).d;
    expect(new Date(d).toISOString().slice(0, 10)).toBe("2026-03-11");
  });

  it("lets search match a receipt by its vendor and type, and returns the fields", async () => {
    const db = openDb(":memory:");
    const h = await doc(db, "/r/scan_0042.pdf", "NWT #4417 DRL 129.00 HST TOTAL $145.77"); // OCR-ish: vendor not spelled out
    await doc(db, "/r/notes.pdf", "Ideas for the garden and the shed");
    saveRecord(db, h, { type: "Receipt", vendor: "Northwind Tools", date: "2026-03-11", total: 145.77, currency: "CAD" }, "m");
    const hits = await search(db, null, "northwind tools receipt");
    expect(hits[0]!.paths[0]).toBe("/r/scan_0042.pdf");
    expect(hits[0]!.trace.record).toBe(true);
    expect(hits[0]!.record?.vendor).toBe("Northwind Tools");
  });
});

describe("amount match", () => {
  it("puts a receipt whose total is the amount asked for first", async () => {
    const db = openDb(":memory:");
    const a = await doc(db, "/r/a.png", "scan dues member 20817 charged 54.99");
    const b = await doc(db, "/r/b.pdf", "receipt total 173.46 hardware store drill bits");
    saveRecord(db, a, { type: "Bill", vendor: "Maple Fitness", date: "2026-03-01", total: 54.99, currency: "" }, "m");
    saveRecord(db, b, { type: "Receipt", vendor: "Northside Hardware", date: "2026-03-11", total: 173.46, currency: "" }, "m");
    const hits = await search(db, null, "receipt for $54.99");
    expect(hits[0]!.paths[0]).toBe("/r/a.png");
    expect(hits[0]!.trace.amount).toBe(true);
  });
});

describe("category tree", () => {
  it("seeds the top level once, however often it runs", () => {
    const db = openDb(":memory:");
    seedCategories(db);
    seedCategories(db);
    const n = (db.prepare("SELECT count(*) AS n FROM facet_values WHERE parent_id IS NULL").get() as { n: number }).n;
    expect(n).toBe(TOP_CATEGORIES.length);
  });

  it("places documents in their nearest category, replacing earlier placements", async () => {
    const db = openDb(":memory:");
    await doc(db, "/a.pdf", "recipes cooking and baking recipes: banana bread with flour, sugar, ripe bananas, butter, baked in the oven for an hour");
    await doc(db, "/b.pdf", "flights hotels trips passports bookings: hotel in Lisbon booked for three nights, flight confirmation and passport details");
    const placed = await assignTopCategories(db, embedder);
    await assignTopCategories(db, embedder);
    const rows = db
      .prepare("SELECT f.path, v.label FROM file_facets ff JOIN files f ON f.id = ff.file_id JOIN facet_values v ON v.id = ff.facet_value_id ORDER BY f.path")
      .all();
    expect(rows).toEqual([
      { path: "/a.pdf", label: "recipes" },
      { path: "/b.pdf", label: "travel" },
    ]);
    expect(placed.size).toBe(2);
  });

  it("leaves documents with only image metadata unplaced", async () => {
    expect(contentWords("PNG image. 640x480 pixels, landscape. taken 2026-06-21, June 2026. camera Google Pixel 8")).toBe(0);
    expect(contentWords("Booking confirmed, flight to Lisbon\n\nPNG image. 1100x700 pixels, landscape")).toBe(5);
    const db = openDb(":memory:");
    await doc(db, "/IMG_1.jpg", "JPEG photo image. 640x480 pixels, landscape. taken 2026-06-21, June 2026. camera Google Pixel 8");
    expect((await assignTopCategories(db, embedder)).size).toBe(0);
  });

  it("k-means separates clearly different groups", () => {
    const v = (x: number, y: number) => new Float32Array([x, y]);
    const a = kmeans([v(1, 0), v(0.9, 0.1), v(0, 1), v(0.1, 0.9)], 2);
    expect(a[0]).toBe(a[1]);
    expect(a[2]).toBe(a[3]);
    expect(a[0]).not.toBe(a[2]);
  });

  it("names new clusters once and keeps their names when members barely change", async () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 4; i++) await doc(db, `/gym-${i}.pdf`, `fitness club monthly dues gym membership payment ${i}, member card, locker rental, towel service, March dues receipt`);
    for (let i = 0; i < 4; i++) await doc(db, `/car-${i}.pdf`, `auto insurance policy premium vehicle coverage ${i}, collision deductible, liability limits, driver record, renewal notice`);
    // This test is about naming, not placement: put all eight in one category directly.
    const finance = seedCategories(db).get("finance")!;
    const hashes = (db.prepare("SELECT hash FROM contents").all() as { hash: string }[]).map((r) => r.hash);
    const all = new Map(hashes.map((h) => [h, finance]));
    const calls: string[] = [];
    const name = stubOrganizer(calls).nameCluster;
    const first = await rebuildClusters(db, all, name, { minFiles: 6, maxClusters: 2 });
    expect(first.named).toBe(2);
    const labels = (db.prepare("SELECT label FROM facet_values WHERE parent_id IS NOT NULL ORDER BY id").all() as { label: string }[]).map((r) => r.label);
    const again = await rebuildClusters(db, all, name, { minFiles: 6, maxClusters: 2 });
    expect(again).toEqual({ kept: 2, named: 0, removed: 0 });
    const after = (db.prepare("SELECT label FROM facet_values WHERE parent_id IS NOT NULL ORDER BY id").all() as { label: string }[]).map((r) => r.label);
    expect(after).toEqual(labels);
    expect(calls.filter((c) => c.startsWith("name:"))).toHaveLength(2);
  });

  it("adds a matching category's files at half weight, without the top-rank bonus", async () => {
    const db = openDb(":memory:");
    await doc(db, "/x.pdf", "Harbourview Inn reservation, check-in August 14");
    await doc(db, "/y.pdf", "Shopping list: apples, oat milk");
    await assignTopCategories(db, embedder);
    db.prepare("DELETE FROM file_facets").run();
    const travel = (db.prepare("SELECT id FROM facet_values WHERE label = 'travel'").get() as { id: number }).id;
    const x = (db.prepare("SELECT id FROM files WHERE path = '/x.pdf'").get() as { id: number }).id;
    db.prepare("INSERT INTO file_facets(file_id, facet_value_id, confidence, source) VALUES (?, ?, 1, 'cluster')").run(x, travel);
    const hits = await search(db, null, "travel");
    expect(hits[0]!.paths[0]).toBe("/x.pdf");
    expect(hits[0]!.trace.category).toEqual({ rank: 1, label: "travel" });
    expect(hits[0]!.trace.bonus).toBe(0);
  });
});

describe("organize job", () => {
  it("extracts records, places documents, names clusters, and skips clusters within a day", async () => {
    const db = openDb(":memory:");
    await doc(db, "/r.pdf", RECEIPT);
    for (let i = 0; i < 7; i++) await doc(db, `/n${i}.md`, `personal notes journal ideas list ${i}: things to remember, plans for the weekend, a few thoughts and reminders`);
    const calls: string[] = [];
    let loads = 0;
    const org = stubOrganizer(calls);
    const opts = { db, embedder, model: org.model, organizer: async () => (loads++, org), now: 1_000_000_000 };
    const r = await organize(opts);
    expect(r.records).toBe(1);
    expect(r.placed).toBeGreaterThan(0);
    expect(r.clusters).not.toBeNull();
    const second = await organize({ ...opts, now: 1_000_000_000 + 3_600_000 });
    expect(second).toEqual({ records: 0, placed: r.placed, clusters: null, stopped: false });
    expect(loads).toBeGreaterThanOrEqual(1);
  });

  it("stops between documents when asked (GPU busy) and loads no model when idle", async () => {
    const db = openDb(":memory:");
    await doc(db, "/r1.pdf", RECEIPT);
    await doc(db, "/r2.pdf", RECEIPT.replace("NORTHWIND", "SOUTHWIND"));
    const calls: string[] = [];
    const r = await organize({ db, embedder, model: "stub-4b", organizer: async () => stubOrganizer(calls), shouldStop: async () => true });
    expect(r).toMatchObject({ records: 0, stopped: true });

    const empty = openDb(":memory:");
    await doc(empty, "/n.md", "garden plan");
    let loads = 0;
    await organize({ db: empty, embedder, model: "stub-4b", organizer: async () => (loads++, stubOrganizer([])), forceClusters: true });
    expect(loads).toBe(0);
  });

  it("still places documents without an organizer model (minimal tier)", async () => {
    const db = openDb(":memory:");
    await doc(db, "/r.pdf", RECEIPT);
    for (let i = 0; i < 7; i++) await doc(db, `/n${i}.md`, `personal notes journal ideas list ${i}: things to remember, plans for the weekend, a few thoughts and reminders`);
    const r = await organize({ db, embedder, model: "none", organizer: null, forceClusters: true });
    expect(r).toMatchObject({ records: 0, clusters: null, stopped: false });
    expect(r.placed).toBeGreaterThan(0);
  });
});
