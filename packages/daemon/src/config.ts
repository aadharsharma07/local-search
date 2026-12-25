import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { Document, parse, parseDocument } from "yaml";
import { TIER_NAMES, type ModelsConfig, type Tier } from "./models.ts";
import { knownFolders } from "./shared/platform.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
/** Index, settings, models and log. LSD_DATA_DIR moves it (used to test a first run). */
export const DATA_DIR = process.env.LSD_DATA_DIR || join(homedir(), ".local-search");

export const DEFAULT_EXCLUDES = [
  "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv", ".cache", ".npm",
  ".pnpm-store", "AppData", "Application Data", "$RECYCLE.BIN", "System Volume Information",
  "Library", ".Trash", "target", "build", "dist", ".next", ".gradle", ".idea", ".vs",
  "My Games", "SteamLibrary", "steamapps", "Epic Games",
];

/** The usual user folders, following Windows/OneDrive redirection. */
export function defaultRoots(): string[] {
  return knownFolders(["Documents", "Downloads", "Desktop", "Pictures"]);
}

/** Settings read from ~/.local-search/config.yaml. Every key is optional. */
export interface DaemonConfig {
  /** Folders to index. Default: Documents, Downloads, Desktop, Pictures (wherever Windows put them). */
  roots: string[];
  /**
   * Never searched: names, file types and paths (see shared/ignore.ts). The built-in list, minus
   * `allow` in the file, plus `excludeDirs` in the file.
   */
  excludeDirs: string[];
  /** Rerank the top results with a cross-encoder (off by default; see docs/DECISIONS.md). */
  rerank: boolean;
  /** Rewrite weak queries with a small LLM and search again (off by default). */
  expand: boolean;
  /** Port for `lsd serve` on 127.0.0.1. */
  port: number;
  /** "Search harder" (Shift+Enter in the popup): rerank + expansion for one search, models loaded on demand. */
  deepSearch: boolean;
  /** Global shortcut that opens the popup (Tauri accelerator syntax). */
  hotkey: string;
  /** Model tier (see models.ts). `lsd setup` writes the tier it picked; "auto" re-picks at every start. */
  models: ModelsConfig;
  /** Pause background work while other programs use more than this much of the GPU (percent). */
  gpuBusyPercent: number;
  /** Pause background work while a laptop runs on battery. */
  pauseOnBattery: boolean;
}

export const CONFIG_PATH = join(DATA_DIR, "config.yaml");

/** Drop repeats, ignoring case; the first spelling wins. */
const unique = (l: string[]) => [...new Map(l.map((e) => [e.toLowerCase(), e] as const).reverse()).values()].reverse();
const without = (l: string[], drop: string[]) => l.filter((e) => !drop.some((d) => d.toLowerCase() === e.toLowerCase()));

/** Load the daemon config over the defaults. A missing file means defaults. */
export function loadDaemonConfig(path = CONFIG_PATH): DaemonConfig {
  const base: DaemonConfig = {
    roots: defaultRoots(),
    excludeDirs: DEFAULT_EXCLUDES,
    rerank: false,
    expand: false,
    port: 7337,
    deepSearch: true,
    hotkey: "Alt+Space",
    models: { tier: "auto" },
    gpuBusyPercent: 30,
    pauseOnBattery: true,
  };
  if (!existsSync(path)) return base;
  const user = (parse(readFileSync(path, "utf8")) ?? {}) as Partial<DaemonConfig> & { allow?: string[] };
  const tier = user.models?.tier;
  if (tier !== undefined && tier !== "auto" && !TIER_NAMES.includes(tier)) {
    throw new Error(`config.yaml: models.tier must be auto or one of ${TIER_NAMES.join(", ")} (got ${tier})`);
  }
  const expand = (p: string) => normalize(p.replace(/^~(?=$|[\\/])/, homedir()));
  return {
    roots: user.roots?.length ? user.roots.map(expand) : base.roots,
    excludeDirs: unique([...without(DEFAULT_EXCLUDES, (user.allow ?? []).map(String)), ...(user.excludeDirs ?? []).map(String)]),
    rerank: user.rerank ?? base.rerank,
    expand: user.expand ?? base.expand,
    port: user.port ?? base.port,
    deepSearch: user.deepSearch ?? base.deepSearch,
    hotkey: user.hotkey ?? base.hotkey,
    models: {
      tier: tier ?? "auto",
      ...(user.models?.organizer ? { organizer: user.models.organizer === "off" ? "off" : expand(user.models.organizer) } : {}),
    },
    gpuBusyPercent: user.gpuBusyPercent ?? base.gpuBusyPercent,
    pauseOnBattery: user.pauseOnBattery ?? base.pauseOnBattery,
  };
}

/**
 * Set models.tier in config.yaml, keeping everything else (comments included). Creates the file
 * when missing.
 */
export function writeTier(tier: Tier | "auto", path = CONFIG_PATH): void {
  const doc = existsSync(path) ? parseDocument(readFileSync(path, "utf8")) : new Document({});
  doc.setIn(["models", "tier"], tier);
  writeFileSync(path, String(doc));
}

/**
 * Save the folders chosen in the app, keeping the rest of the file. null means the usual folders.
 * Always leaves a config.yaml behind: its presence marks first-run setup as done.
 */
export function writeAppConfig(roots: string[] | null, path = CONFIG_PATH): void {
  const doc = existsSync(path) ? parseDocument(readFileSync(path, "utf8")) : new Document({ models: { tier: "auto" } });
  if (roots) doc.set("roots", roots);
  else doc.delete("roots");
  writeFileSync(path, String(doc));
}

/**
 * Save the whole "never search" list as changes to the built-in one, so entries added to the
 * built-in list in a later version still arrive.
 */
export function writeIgnore(list: string[], path = CONFIG_PATH): void {
  const doc = existsSync(path) ? parseDocument(readFileSync(path, "utf8")) : new Document({});
  const put = (key: string, l: string[]) => (l.length ? doc.set(key, l) : doc.delete(key));
  put("excludeDirs", without(unique(list), DEFAULT_EXCLUDES));
  put("allow", without(DEFAULT_EXCLUDES, list));
  writeFileSync(path, String(doc));
}

export function defaultPython(): string {
  // The installed app carries its own Python next to the daemon executable (scripts/build-runtime.mjs).
  if (process.env.LSD_PACKAGED) return join(dirname(process.execPath), "python", "python.exe");
  return process.platform === "win32"
    ? join(REPO_ROOT, "worker", ".venv", "Scripts", "python.exe")
    : join(REPO_ROOT, "worker", ".venv", "bin", "python");
}
