// Typed records: fields pulled out of receipts, invoices, bills and tax slips by a local LLM, so
// a search can match the vendor or document type even when the text (often OCR) doesn't say it.
// Candidates are picked by model-free rules; extraction runs in the background (enrich/organize).

import type { DB } from "../db/index.ts";

export const RECORD_TYPES = ["Receipt", "Invoice", "Bill", "TaxDoc", "Statement", "Other"] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export interface RecordFields {
  type: RecordType;
  vendor: string;
  /** YYYY-MM-DD, or "" when unknown. */
  date: string;
  total: number | null;
  currency: string;
}

/** JSON schema the extraction model is constrained to (node-llama-cpp grammar). */
export const RECORD_SCHEMA = {
  type: "object",
  properties: {
    type: { enum: [...RECORD_TYPES] },
    vendor: { type: "string" },
    date: { type: "string" },
    total: { oneOf: [{ type: "number" }, { type: "null" }] },
    currency: { type: "string" },
  },
  required: ["type", "vendor", "date", "total", "currency"],
} as const;

/** Turns document text into fields; the 4B model in production, a stub in tests. */
export type ExtractRecordFn = (text: string) => Promise<RecordFields | null>;

const MONEY = /(?:[$€£]\s?\d[\d,]*[.,]\d{2}\b|\b\d[\d,]*[.,]\d{2}\s?(?:CAD|USD|EUR|GBP)\b|\bTOTAL\b[^\n]{0,20}\d+[.,]\d{2})/i;
const DOC_WORDS =
  /\b(total|subtotal|amount (?:due|charged|paid)|balance due|invoice|receipt|order (?:no|number|#)|hst|gst|pst|vat|tax|dues|rx\b|payment|paid|statement|bill(?:ed|ing)?)\b/i;

/** Model-free gate: text that looks like a receipt, invoice, bill or tax slip. */
export function isRecordCandidate(text: string): boolean {
  const head = text.slice(0, 4000);
  return MONEY.test(head) && DOC_WORDS.test(head);
}

/** Prompt for the extraction model: instructions plus the start of the document. */
export function recordPrompt(text: string): string {
  return [
    "Extract the fields of this document as JSON.",
    "type: Receipt (a purchase), Invoice (a bill for work or goods, often numbered), Bill (utility, phone, rent),",
    "TaxDoc (tax form or slip), Statement (bank or card statement) or Other.",
    "vendor: the business or organisation that issued it (\"\" if none). date: YYYY-MM-DD or \"\".",
    "total: the final amount as a number, or null. currency: a 3-letter code, or \"\".",
    "",
    "Document:",
    text.slice(0, 2500),
  ].join("\n");
}

/**
 * Clean up model output: known type, trimmed strings, a valid date, a finite total. With the
 * document text, a currency is kept only when the document names it (models default to USD), and a
 * date only when its year appears in the document.
 */
export function normalizeRecord(raw: unknown, text?: string): RecordFields | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const type = RECORD_TYPES.includes(r.type as RecordType) ? (r.type as RecordType) : "Other";
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(str(r.date, 10)) && !Number.isNaN(Date.parse(str(r.date, 10))) ? str(r.date, 10) : "";
  const total = typeof r.total === "number" && Number.isFinite(r.total) ? Math.round(r.total * 100) / 100 : null;
  let currency = str(r.currency, 3).toUpperCase();
  if (text !== undefined && currency && !new RegExp(`\\b${currency}\\b`, "i").test(text)) currency = "";
  // Small models fill in a date the document doesn't have (often with the wrong year): keep it only
  // when its year is written in the text, in full or as two digits ("05/07/26").
  const year = date.slice(0, 4);
  const datedInText = text === undefined || !date || new RegExp(`\\b(?:${year}|${year.slice(2)})\\b`).test(text);
  return { type, vendor: str(r.vendor, 80), date: datedInText ? date : "", total, currency };
}

/** Contents that look like records and have no record from this model yet. */
export function pendingRecords(db: DB, model: string, limit = 50): { hash: string; text: string }[] {
  const rows = db
    .prepare(
      `SELECT c.hash, c.text FROM contents c
       WHERE EXISTS (SELECT 1 FROM files f WHERE f.content_hash = c.hash AND f.deleted_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM records r WHERE r.content_hash = c.hash AND r.model = ?)`,
    )
    .all(model) as { hash: string; text: string }[];
  return rows.filter((r) => isRecordCandidate(r.text)).slice(0, limit);
}

/** Store a record; its date fills the content date when the content has none. */
export function saveRecord(db: DB, hash: string, fields: RecordFields, model: string): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO records(content_hash, type, fields_json, model, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(content_hash) DO UPDATE SET type = excluded.type, fields_json = excluded.fields_json,
         model = excluded.model, created_at = excluded.created_at`,
    ).run(hash, fields.type, JSON.stringify(fields), model, Date.now());
    if (fields.date) {
      db.prepare("UPDATE contents SET content_date = ? WHERE hash = ? AND content_date IS NULL").run(
        new Date(`${fields.date}T12:00:00`).getTime(),
        hash,
      );
    }
  })();
}

/** Words a search can match a record by: its type (and common names for it) and vendor. */
export function recordWords(f: Pick<RecordFields, "type" | "vendor">): string {
  const typeWords: Record<RecordType, string> = {
    Receipt: "receipt purchase",
    Invoice: "invoice bill",
    Bill: "bill",
    TaxDoc: "tax",
    Statement: "statement",
    Other: "",
  };
  return `${typeWords[f.type]} ${f.vendor}`.trim();
}

/** Record fields per content hash, for search. */
export function recordsByHash(db: DB): Map<string, RecordFields> {
  const rows = db.prepare("SELECT content_hash, fields_json FROM records").all() as { content_hash: string; fields_json: string }[];
  const out = new Map<string, RecordFields>();
  for (const r of rows) {
    try {
      out.set(r.content_hash, JSON.parse(r.fields_json) as RecordFields);
    } catch {
      /* skip a damaged row */
    }
  }
  return out;
}
