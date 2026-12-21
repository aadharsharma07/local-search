// `lsd setup`: check the install, pick models for this machine, download them, start at logon.
// Safe to re-run: each step checks what is already there.

import { existsSync } from "node:fs";
import { CONFIG_PATH, defaultPython, type DaemonConfig } from "./config.ts";
import { GB, type Hardware } from "./hardware.ts";
import { checkFit, localModelPath, modelUris, pickTier, TIERS, type Fit, type Tier, type TierChoice } from "./models.ts";
import { WorkerClient } from "./shared/worker.ts";

export interface Check {
  name: string;
  ok: boolean;
  /** Not fatal: works, but worse (e.g. RapidOCR instead of Windows OCR). */
  warn?: boolean;
  detail: string;
  /** What to run or do when it fails. */
  fix?: string;
}

const VENV_FIX = 'py -3.12 -m venv worker\\.venv; worker\\.venv\\Scripts\\python -m pip install -e "worker[ocr,windows,dev]"';

export function checkNode(version = process.versions.node): Check {
  const major = Number(version.split(".")[0]);
  return major >= 22
    ? { name: "Node.js", ok: true, detail: version }
    : { name: "Node.js", ok: false, detail: `${version} (22 or newer needed)`, fix: "Install Node.js 24 LTS from https://nodejs.org" };
}

/** OCR engines the worker found, turned into a check. */
export function checkOcr(engines: string[]): Check {
  if (engines.includes("windows")) return { name: "OCR", ok: true, detail: `Windows OCR${engines.length > 1 ? ` (+ ${engines.filter((e) => e !== "windows").join(", ")})` : ""}` };
  if (engines.length) {
    return {
      name: "OCR",
      ok: true,
      warn: true,
      detail: `${engines.join(", ")} (Windows OCR unavailable: slower, and weaker on photos of documents)`,
      fix: "Settings → Time & language → Language & region: add a language with \"Optical character recognition\", then re-run lsd setup",
    };
  }
  return {
    name: "OCR",
    ok: true,
    warn: true,
    detail: "none: text in images and scans won't be searchable",
    fix: 'worker\\.venv\\Scripts\\python -m pip install -e "worker[ocr,windows]"',
  };
}

/** Everything that must work before indexing: Node, SQLite extensions, the Python worker, OCR. */
export async function doctor(python = defaultPython()): Promise<Check[]> {
  const checks: Check[] = [checkNode()];
  try {
    const { openDb } = await import("./db/index.ts");
    openDb(":memory:").close();
    checks.push({ name: "SQLite (better-sqlite3 + sqlite-vec)", ok: true, detail: "loads" });
  } catch (e) {
    checks.push({
      name: "SQLite (better-sqlite3 + sqlite-vec)",
      ok: false,
      detail: (e as Error).message.split("\n")[0]!,
      fix: "Install VS 2022 Build Tools with the C++ workload and ClangCL (see docs/SETUP.md), then pnpm install",
    });
  }
  if (!existsSync(python)) {
    checks.push({ name: "Python worker", ok: false, detail: `no venv at ${python}`, fix: VENV_FIX });
    return checks;
  }
  const worker = new WorkerClient(python, 60_000);
  try {
    const p = await worker.ping();
    checks.push({ name: "Python worker", ok: true, detail: `Python ${p.python}, extractor ${p.extractor}` });
    checks.push(checkOcr((await worker.engines()).ocr));
  } catch (e) {
    checks.push({ name: "Python worker", ok: false, detail: (e as Error).message, fix: VENV_FIX });
  } finally {
    worker.close();
  }
  return checks;
}

export function formatCheck(c: Check): string {
  const mark = !c.ok ? "✗" : c.warn ? "!" : "✓";
  return `  ${mark} ${c.name}: ${c.detail}${c.fix && (!c.ok || c.warn) ? `\n      fix: ${c.fix}` : ""}`;
}

/**
 * Tier from the hardware, then checked against llama.cpp's estimate for the organizer: a large-GPU
 * pick whose 4B can't sit fully on the GPU right now drops to the small tier.
 */
export async function chooseTier(hw: Hardware, modelsDir: string, fit: (uri: string) => Promise<Fit> = (u) => checkFit(u, modelsDir)): Promise<TierChoice & { fit?: Fit }> {
  const choice = pickTier(hw);
  const organizer = TIERS[choice.tier].organizer;
  if (!organizer || choice.tier === "cpu") return choice;
  let f: Fit;
  try {
    f = await fit(organizer);
  } catch {
    return choice; // offline or no header: keep the table's pick
  }
  if (choice.tier === "gpu-large" && f.gpuLayers < f.totalLayers) {
    return { tier: "gpu-small", reason: `${choice.reason}, but the 4B organizer would not fit fully (${f.gpuLayers}/${f.totalLayers} layers)`, fit: f };
  }
  return { ...choice, fit: f };
}

export interface Download {
  uri: string;
  local: string | null;
}

/** The tier's models and whether each is already downloaded. */
export function modelsToFetch(tier: Tier, cfg: Pick<DaemonConfig, "deepSearch">, modelsDir: string, organizer?: string | null): Download[] {
  const spec = TIERS[tier];
  const uris = modelUris({ organizer: organizer === undefined ? spec.organizer : organizer, deepSearch: spec.deepSearch && cfg.deepSearch });
  return uris.map((uri) => ({ uri, local: localModelPath(uri, modelsDir) }));
}

export function formatBytes(n: number): string {
  return n >= GB ? `${(n / GB).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`;
}

export const SETUP_DONE = (startupFile: string | null) =>
  [
    "",
    "Done.",
    startupFile ? `  The daemon starts at your next logon (or now: pnpm lsd serve).` : "  Start the daemon with: pnpm lsd serve",
    `  Settings: ${CONFIG_PATH}`,
    "  Popup: install it from the popup build artifact (docs/SETUP.md, section 3), then press Alt+Space.",
  ].join("\n");
