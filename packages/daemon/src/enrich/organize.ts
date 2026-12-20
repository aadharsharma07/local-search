// Background "organize" job: receipt fields for documents that look like records, top-level
// category placement for every document, and named sub-clusters at most once a day. Runs after
// indexing goes idle (serve.ts) or by hand (`lsd organize`). The 4B model loads only when there is
// something for it to do.

import type { DB } from "../db/index.ts";
import type { Embedder } from "../embed/index.ts";
import type { Organizer } from "../embed/extras.ts";
import { assignTopCategories, rebuildClusters } from "./categories.ts";
import { pendingRecords, saveRecord } from "./records.ts";

export const CLUSTER_EVERY_MS = 24 * 3_600_000;

export interface OrganizeOptions {
  db: DB;
  embedder: Embedder;
  /** Model id recorded with each record; a different id means records are redone. */
  model: string;
  /** Loads the 4B model on first call (and keeps it until the caller unloads it). */
  organizer: () => Promise<Organizer>;
  log?: (s: string) => void;
  /** Checked between model calls; true stops the job early (e.g. the GPU is busy). */
  shouldStop?: () => Promise<boolean>;
  /** Rebuild clusters even if they were rebuilt in the last day. */
  forceClusters?: boolean;
  now?: number;
}

export interface OrganizeResult {
  records: number;
  placed: number;
  clusters: { kept: number; named: number; removed: number } | null;
  stopped: boolean;
}

export async function organize(o: OrganizeOptions): Promise<OrganizeResult> {
  const { db, log = () => {} } = o;
  const now = o.now ?? Date.now();
  const res: OrganizeResult = { records: 0, placed: 0, clusters: null, stopped: false };

  // 1. Receipt fields, a few at a time so a busy GPU can stop the job between documents.
  for (let batch = pendingRecords(db, o.model, 20); batch.length; batch = pendingRecords(db, o.model, 20)) {
    const org = await o.organizer();
    for (const r of batch) {
      if (await o.shouldStop?.()) return { ...res, stopped: true };
      const fields = await org.extractRecord(r.text);
      // An unreadable document still gets a row, so it isn't retried on every run.
      saveRecord(db, r.hash, fields ?? { type: "Other", vendor: "", date: "", total: null, currency: "" }, o.model);
      res.records++;
    }
    log(`organize: ${res.records} records`);
  }

  // 2. Top-level categories: cheap (stored vectors, no model call), so redone every run.
  const placed = await assignTopCategories(db, o.embedder);
  res.placed = placed.size;

  // 3. Named sub-clusters, at most once a day.
  const last = Number((db.prepare("SELECT value FROM meta WHERE key = 'organize_clusters_at'").get() as { value: string } | undefined)?.value ?? 0);
  if (o.forceClusters || now - last >= CLUSTER_EVERY_MS) {
    res.clusters = await rebuildClusters(db, placed, async (parent, samples) => (await o.organizer()).nameCluster(parent, samples), {
      shouldStop: o.shouldStop,
    });
    db.prepare("INSERT INTO meta(key, value) VALUES ('organize_clusters_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      String(now),
    );
    log(`organize: clusters kept ${res.clusters.kept} · named ${res.clusters.named} · removed ${res.clusters.removed}`);
  }
  return res;
}
