// Which models this machine runs. A few tested tiers, picked from the hardware profile (the idea of
// whichllm, but limited to models benchmarked here and decided without a network call). The
// embedder is the same in every tier so an index moves between machines unchanged.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { GB, getSharedLlama, type GpuMode, type Hardware } from "./hardware.ts";
import { EMBEDDINGGEMMA } from "./embed/index.ts";

export const RERANKER_URI = "hf:ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/qwen3-reranker-0.6b-q8_0.gguf";
export const EXPANSION_URI = "hf:tobil/qmd-query-expansion-1.7B-gguf/qmd-query-expansion-1.7B-q4_k_m.gguf";
/** Organizer for machines with a roomy GPU (receipt fields, cluster names, test searches). */
export const ORGANIZER_LARGE = "hf:unsloth/Qwen3-4B-Instruct-2507-GGUF/Qwen3-4B-Instruct-2507-Q4_K_M.gguf";
/** Organizer for small GPUs and CPUs: about half the memory, and noticeably faster on a CPU. */
export const ORGANIZER_SMALL = "hf:unsloth/Qwen3-1.7B-GGUF/Qwen3-1.7B-Q4_K_M.gguf";

export const TIER_NAMES = ["gpu-large", "gpu-small", "cpu", "minimal"] as const;
export type Tier = (typeof TIER_NAMES)[number];

export interface TierSpec {
  /** Where models run: "cpu" keeps llama.cpp off the GPU entirely. */
  gpu: GpuMode;
  /** Background organize model; null turns receipts and clusters off. */
  organizer: string | null;
  /** "Search harder" (reranker + expansion) available. */
  deepSearch: boolean;
  /** Pause background work while games or video use the GPU. Pointless when models run on the CPU. */
  gpuPause: boolean;
  /** Files per indexing slice; smaller on the CPU so pauses and new searches get in sooner. */
  indexSlice: number;
}

export const TIERS: Record<Tier, TierSpec> = {
  "gpu-large": { gpu: "auto", organizer: ORGANIZER_LARGE, deepSearch: true, gpuPause: true, indexSlice: 10 },
  "gpu-small": { gpu: "auto", organizer: ORGANIZER_SMALL, deepSearch: true, gpuPause: true, indexSlice: 10 },
  cpu: { gpu: "cpu", organizer: ORGANIZER_SMALL, deepSearch: true, gpuPause: false, indexSlice: 3 },
  minimal: { gpu: "auto", organizer: null, deepSearch: false, gpuPause: false, indexSlice: 3 },
};

export const TIER_SUMMARY: Record<Tier, string> = {
  "gpu-large": "everything on the GPU, 4B organizer",
  "gpu-small": "everything on the GPU, 1.7B organizer",
  cpu: "models on the CPU, 1.7B organizer, search harder is slower",
  minimal: "search only: no receipts, categories by vector only, no search harder",
};

/** Dedicated GPU memory that comfortably holds embedder + 4B organizer + search-harder pair. */
export const LARGE_VRAM = 6 * GB;
/** Enough for embedder + 1.7B organizer + search-harder pair. */
export const SMALL_VRAM = 3 * GB;
/** Below this much RAM, background LLMs compete with the user's own programs. */
export const MIN_LLM_RAM = 15 * GB; // "16 GB" machines report a little under 16

export interface TierChoice {
  tier: Tier;
  reason: string;
}

/** The tier for a hardware profile. Uses total memory, not free, so a running game doesn't downgrade it. */
export function pickTier(hw: Hardware): TierChoice {
  const gb = (n: number) => `${Math.round(n / GB)} GB`;
  const enoughRam = hw.ramTotal >= MIN_LLM_RAM;
  if (hw.backend !== "cpu" && !hw.unified) {
    if (hw.vramTotal >= LARGE_VRAM) return { tier: "gpu-large", reason: `${gb(hw.vramTotal)} of GPU memory` };
    if (hw.vramTotal >= SMALL_VRAM) return { tier: "gpu-small", reason: `${gb(hw.vramTotal)} of GPU memory (under ${gb(LARGE_VRAM)})` };
  }
  if (hw.backend !== "cpu" && hw.unified && enoughRam) {
    return { tier: "gpu-small", reason: `integrated GPU sharing ${gb(hw.ramTotal)} of RAM` };
  }
  if (!enoughRam) return { tier: "minimal", reason: `${gb(hw.ramTotal)} of RAM (background models need about 16 GB)` };
  const why = hw.backend === "cpu" ? "no GPU llama.cpp can use" : `only ${gb(hw.vramTotal)} of GPU memory`;
  return { tier: "cpu", reason: `${why}; ${gb(hw.ramTotal)} of RAM` };
}

/** The models section of config.yaml. */
export interface ModelsConfig {
  /** "auto" picks from the hardware at every daemon start. */
  tier: Tier | "auto";
  /** A GGUF URI or path that replaces the tier's organizer; "off" disables it. */
  organizer?: string;
}

export interface ResolvedModels extends TierSpec {
  tier: Tier;
  reason: string;
}

/** Tier from config (or the hardware when "auto"), with an organizer override applied. */
export function resolveModels(cfg: ModelsConfig, hw: Hardware | null): ResolvedModels {
  const choice: TierChoice =
    cfg.tier !== "auto" ? { tier: cfg.tier, reason: "set in config.yaml" } : hw ? pickTier(hw) : { tier: "gpu-large", reason: "default" };
  const spec = { ...TIERS[choice.tier] };
  if (cfg.organizer) spec.organizer = cfg.organizer === "off" ? null : cfg.organizer;
  return { ...choice, ...spec };
}

/** Every model a tier will load, embedder first. */
export function modelUris(m: Pick<TierSpec, "organizer" | "deepSearch">): string[] {
  return [EMBEDDINGGEMMA.uri, ...(m.organizer ? [m.organizer] : []), ...(m.deepSearch ? [RERANKER_URI, EXPANSION_URI] : [])];
}

export interface Fit {
  uri: string;
  /** 0..1 from llama.cpp's own estimate; 1 means it runs fully on the GPU with the context we use. */
  score: number;
  gpuLayers: number;
  totalLayers: number;
  vramBytes: number;
  ramBytes: number;
  sizeBytes: number;
}

/**
 * llama.cpp's estimate of how a model fits right now, from the GGUF header only (a local file if
 * downloaded, otherwise a few KB read from Hugging Face). Used by `lsd setup`, never by the daemon.
 */
export async function checkFit(uri: string, modelsDir: string, contextSize = 2048): Promise<Fit> {
  const { readGgufFileInfo, GgufInsights } = await import("node-llama-cpp");
  const local = localModelPath(uri, modelsDir);
  const info = await readGgufFileInfo(local ?? uri, { logWarnings: false });
  const llama = await getSharedLlama();
  const insights = await GgufInsights.from(info, llama);
  const r = await insights.configurationResolver.resolveAndScoreConfig({ targetContextSize: contextSize });
  return {
    uri,
    score: r.compatibilityScore,
    gpuLayers: r.resolvedValues.gpuLayers,
    totalLayers: insights.totalLayers,
    vramBytes: r.resolvedValues.totalVramUsage,
    ramBytes: r.resolvedValues.totalRamUsage,
    sizeBytes: insights.modelSize,
  };
}

/** Where node-llama-cpp stores an hf: URI in modelsDir, if already downloaded. */
export function localModelPath(uri: string, modelsDir: string): string | null {
  const m = /^hf:([^/]+)\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) return existsSync(uri) ? uri : null;
  const [, user, repo, file] = m;
  for (const name of [`hf_${user}_${file}`, `hf_${user}_${repo}_${file}`, file!]) {
    const p = join(modelsDir, name);
    if (existsSync(p)) return p;
  }
  return null;
}
