import type { WorkerClient } from "./worker.ts";

/** Pictures kept in memory (a few KB each). Nothing is written to disk. */
const KEEP = 300;

/**
 * Small pictures of a PDF's first page, for the popup's result icons. Runs its own worker process,
 * so a preview never waits behind indexing or OCR; it starts on first use and stops when idle.
 */
export class Previews {
  private worker: WorkerClient | null = null;
  private idle: NodeJS.Timeout | null = null;
  private cache = new Map<string, Promise<string | null>>();
  constructor(
    private open: () => WorkerClient,
    private idleMs = 60_000,
  ) {}

  /** A data: URL, or null when the file can't be drawn (locked, broken, cloud-only). */
  get(path: string, mtime: number): Promise<string | null> {
    const key = `${path}\n${mtime}`;
    const hit = this.cache.get(key) ?? this.draw(path);
    this.cache.delete(key); // re-added last, so the oldest unused one goes first
    this.cache.set(key, hit);
    if (this.cache.size > KEEP) this.cache.delete(this.cache.keys().next().value!);
    return hit;
  }

  private async draw(path: string): Promise<string | null> {
    try {
      this.worker ??= this.open();
      this.rest();
      const { jpeg } = await this.worker.request<{ jpeg: string | null }>({ op: "preview", path }, 10_000);
      return jpeg && `data:image/jpeg;base64,${jpeg}`;
    } catch {
      return null;
    }
  }

  private rest() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), this.idleMs);
    this.idle.unref();
  }

  close() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.worker?.close();
    this.worker = null;
  }
}
