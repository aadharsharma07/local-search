// What this machine can run: GPU backend and memory, RAM, cores, and whether it is on battery.
// Read through node-llama-cpp (the same library that runs the models), so "has a usable GPU" means
// llama.cpp actually found one (CUDA or Vulkan), not just that a graphics card is installed.

import { execFile } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";

type Llama = import("node-llama-cpp").Llama;

export type Backend = "cuda" | "vulkan" | "metal" | "cpu";

export interface Hardware {
  backend: Backend;
  gpuNames: string[];
  /** Bytes; 0 without a GPU. */
  vramTotal: number;
  vramFree: number;
  /** GPU memory shared with the CPU (integrated graphics). */
  unified: boolean;
  ramTotal: number;
  cpuCores: number;
  /** Why the GPU could not be used, when it was tried and failed. */
  gpuError?: string;
}

export type GpuMode = "auto" | "cpu";

let shared: { mode: GpuMode; llama: Promise<Llama>; gpuError?: string } | null = null;

/**
 * One llama.cpp instance per process, shared by every model. "auto" tries CUDA/Vulkan and falls
 * back to the CPU if the GPU backend fails to start; "cpu" never touches the GPU. The first call
 * fixes the mode for the life of the process.
 */
export function getSharedLlama(mode: GpuMode = shared?.mode ?? "auto"): Promise<Llama> {
  if (shared) return shared.llama;
  const state: { mode: GpuMode; llama: Promise<Llama>; gpuError?: string } = { mode, llama: null as never };
  state.llama = (async () => {
    const { getLlama } = await import("node-llama-cpp");
    // The installed app never compiles or downloads llama.cpp: it uses the binaries it came with.
    const fixed = process.env.LSD_PACKAGED ? ({ build: "never", skipDownload: true } as const) : {};
    if (mode === "cpu") return getLlama({ gpu: false, ...fixed });
    try {
      return await getLlama({ gpu: "auto", ...fixed });
    } catch (e) {
      state.gpuError = (e as Error).message;
      return getLlama({ gpu: false, ...fixed });
    }
  })();
  shared = state;
  return state.llama;
}

/** The mode the shared instance was created with, if any (for logs). */
export function sharedLlamaMode(): GpuMode | null {
  return shared?.mode ?? null;
}

export async function detectHardware(mode: GpuMode = "auto"): Promise<Hardware> {
  const llama = await getSharedLlama(mode);
  const gpu = llama.gpu;
  const base = { ramTotal: totalmem(), cpuCores: availableParallelism(), ...(shared?.gpuError ? { gpuError: shared.gpuError } : {}) };
  if (!gpu) return { backend: "cpu", gpuNames: [], vramTotal: 0, vramFree: 0, unified: false, ...base };
  const vram = await llama.getVramState();
  return {
    backend: gpu,
    gpuNames: await llama.getGpuDeviceNames(),
    vramTotal: vram.total,
    vramFree: vram.free,
    unified: vram.unifiedSize > 0,
    ...base,
  };
}

export const GB = 1024 ** 3;

export function formatHardware(hw: Hardware): string {
  const gb = (n: number) => `${(n / GB).toFixed(1)} GB`;
  const gpu =
    hw.backend === "cpu"
      ? `none usable${hw.gpuError ? ` (${hw.gpuError})` : ""}`
      : `${hw.gpuNames.join(", ") || "unknown"} · ${hw.backend} · ${gb(hw.vramTotal)}${hw.unified ? " shared" : ""} (${gb(hw.vramFree)} free)`;
  return `GPU: ${gpu}\nRAM: ${gb(hw.ramTotal)} · CPU threads: ${hw.cpuCores}`;
}

/**
 * Win32_Battery BatteryStatus values, one per battery: 1 means discharging (on battery); 2 and up
 * mean on mains power (charging, full, etc.). No lines means no battery (a desktop).
 */
export function parseBatteryStatus(out: string): boolean {
  const codes = out.split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0);
  return codes.length > 0 && codes.every((c) => c === 1);
}

/** True while a laptop runs on battery. Desktops, other systems and errors report false. */
export function onBattery(): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  const script = "Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | ForEach-Object { $_.BatteryStatus }";
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15_000 }, (err, out) =>
      resolve(err ? false : parseBatteryStatus(out)),
    );
  });
}
