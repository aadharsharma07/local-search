import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDaemonConfig, writeTier } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { needsNoThink } from "../src/embed/extras.ts";
import { HashEmbedder } from "../src/embed/index.ts";
import { GB, parseBatteryStatus, type Hardware } from "../src/hardware.ts";
import { localModelPath, modelUris, ORGANIZER_LARGE, ORGANIZER_SMALL, pickTier, RERANKER_URI, resolveModels } from "../src/models.ts";
import { Indexer } from "../src/serve.ts";
import { checkNode, checkOcr, chooseTier, modelsToFetch } from "../src/setup.ts";
import type { WorkerClient } from "../src/shared/worker.ts";
import { startupScript } from "../src/startup.ts";

const hw = (over: Partial<Hardware>): Hardware => ({
  backend: "vulkan",
  gpuNames: ["Test GPU"],
  vramTotal: 8 * GB,
  vramFree: 7 * GB,
  unified: false,
  ramTotal: 32 * GB,
  cpuCores: 16,
  ...over,
});

describe("model tiers", () => {
  it("picks from GPU memory, then RAM", () => {
    expect(pickTier(hw({})).tier).toBe("gpu-large");
    expect(pickTier(hw({ vramTotal: 12 * GB, vramFree: 1 * GB })).tier).toBe("gpu-large"); // total, not free
    expect(pickTier(hw({ vramTotal: 4 * GB })).tier).toBe("gpu-small");
    expect(pickTier(hw({ vramTotal: 2 * GB })).tier).toBe("cpu");
    expect(pickTier(hw({ backend: "cpu", vramTotal: 0 })).tier).toBe("cpu");
    expect(pickTier(hw({ backend: "cpu", vramTotal: 0, ramTotal: 8 * GB })).tier).toBe("minimal");
    expect(pickTier(hw({ vramTotal: 2 * GB, ramTotal: 8 * GB })).tier).toBe("minimal");
  });

  it("treats integrated graphics by system RAM", () => {
    expect(pickTier(hw({ unified: true, vramTotal: 16 * GB, ramTotal: 16 * GB })).tier).toBe("gpu-small");
    expect(pickTier(hw({ unified: true, vramTotal: 8 * GB, ramTotal: 8 * GB })).tier).toBe("minimal");
  });

  it("counts a '16 GB' machine that reports a little less as 16 GB", () => {
    expect(pickTier(hw({ backend: "cpu", vramTotal: 0, ramTotal: 15.8 * GB })).tier).toBe("cpu");
  });

  it("resolves config: explicit tier, auto, and organizer override", () => {
    expect(resolveModels({ tier: "auto" }, hw({})).organizer).toBe(ORGANIZER_LARGE);
    const small = resolveModels({ tier: "gpu-small" }, null);
    expect(small).toMatchObject({ tier: "gpu-small", organizer: ORGANIZER_SMALL, reason: "set in config.yaml" });
    expect(resolveModels({ tier: "cpu" }, null)).toMatchObject({ gpu: "cpu", gpuPause: false, indexSlice: 3 });
    expect(resolveModels({ tier: "minimal" }, null)).toMatchObject({ organizer: null, deepSearch: false });
    expect(resolveModels({ tier: "minimal", organizer: "hf:x/y/z.gguf" }, null).organizer).toBe("hf:x/y/z.gguf");
    expect(resolveModels({ tier: "gpu-large", organizer: "off" }, null).organizer).toBeNull();
  });

  it("lists the models a tier loads", () => {
    expect(modelUris({ organizer: null, deepSearch: false })).toHaveLength(1);
    expect(modelUris({ organizer: ORGANIZER_SMALL, deepSearch: true })).toContain(RERANKER_URI);
  });

  it("drops to the small tier when the 4B would not fit fully on the GPU", async () => {
    const fit = (gpuLayers: number) => async (uri: string) => ({ uri, score: 1, gpuLayers, totalLayers: 36, vramBytes: 0, ramBytes: 0, sizeBytes: 0 });
    expect((await chooseTier(hw({}), "", fit(36))).tier).toBe("gpu-large");
    expect((await chooseTier(hw({}), "", fit(20))).tier).toBe("gpu-small");
    const offline = async () => {
      throw new Error("offline");
    };
    expect((await chooseTier(hw({}), "", offline)).tier).toBe("gpu-large");
  });

  it("finds downloaded models by node-llama-cpp's file naming", () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-models-"));
    writeFileSync(join(dir, "hf_unsloth_Qwen3-1.7B-Q4_K_M.gguf"), "");
    expect(localModelPath(ORGANIZER_SMALL, dir)).toBe(join(dir, "hf_unsloth_Qwen3-1.7B-Q4_K_M.gguf"));
    expect(localModelPath(ORGANIZER_LARGE, dir)).toBeNull();
    const list = modelsToFetch("gpu-small", { deepSearch: false }, dir);
    expect(list.map((d) => !!d.local)).toEqual([false, true]);
  });

  it("turns thinking off only for hybrid Qwen3 models", () => {
    expect(needsNoThink(ORGANIZER_SMALL)).toBe(true);
    expect(needsNoThink(ORGANIZER_LARGE)).toBe(false);
    expect(needsNoThink("hf:x/y/other-model.gguf")).toBe(false);
  });
});

describe("config models section", () => {
  it("defaults to auto, reads a tier and rejects unknown ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-cfg-"));
    const file = join(dir, "config.yaml");
    expect(loadDaemonConfig(file)).toMatchObject({ models: { tier: "auto" }, gpuBusyPercent: 30, pauseOnBattery: true });
    writeFileSync(file, "models:\n  tier: cpu\n  organizer: off\ngpuBusyPercent: 60\npauseOnBattery: false\n");
    expect(loadDaemonConfig(file)).toMatchObject({ models: { tier: "cpu", organizer: "off" }, gpuBusyPercent: 60, pauseOnBattery: false });
    writeFileSync(file, "models:\n  tier: huge\n");
    expect(() => loadDaemonConfig(file)).toThrow(/models.tier/);
  });

  it("writes the tier and keeps the rest of the file, comments included", () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-cfg-"));
    const file = join(dir, "config.yaml");
    writeFileSync(file, "# my folders\nroots:\n  - ~/Stuff\n");
    writeTier("gpu-small", file);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# my folders");
    expect(loadDaemonConfig(file).models.tier).toBe("gpu-small");
    expect(loadDaemonConfig(file).roots).toHaveLength(1);
    const fresh = join(dir, "new", "config.yaml");
    mkdirSync(join(dir, "new"));
    writeTier("minimal", fresh);
    expect(loadDaemonConfig(fresh).models.tier).toBe("minimal");
  });
});

describe("install checks", () => {
  it("needs Node 22 or newer", () => {
    expect(checkNode("24.1.0").ok).toBe(true);
    expect(checkNode("20.11.0").ok).toBe(false);
  });

  it("warns without Windows OCR", () => {
    expect(checkOcr(["windows", "rapidocr"])).toMatchObject({ ok: true });
    expect(checkOcr(["windows"]).warn).toBeUndefined();
    expect(checkOcr(["rapidocr"])).toMatchObject({ ok: true, warn: true });
    expect(checkOcr([])).toMatchObject({ ok: true, warn: true });
  });
});

describe("pausing background work", () => {
  it("reads battery status: only discharging counts as on battery", () => {
    expect(parseBatteryStatus("")).toBe(false); // desktop
    expect(parseBatteryStatus("1\r\n")).toBe(true);
    expect(parseBatteryStatus("2\r\n")).toBe(false);
    expect(parseBatteryStatus("1\r\n2\r\n")).toBe(false);
  });

  const indexer = (o: { gpu?: number; battery?: boolean; gpuPause?: boolean; pauseOnBattery?: boolean }) => {
    let gpuProbes = 0;
    const ix = new Indexer({
      db: openDb(":memory:"),
      worker: {} as WorkerClient,
      embedder: new HashEmbedder(),
      cfg: { ...loadDaemonConfig(join(tmpdir(), "none.yaml")), roots: [] },
      log: () => {},
      gpuCheckMs: 0,
      gpu: async () => (gpuProbes++, o.gpu ?? 0),
      battery: async () => o.battery ?? false,
      ...(o.gpuPause !== undefined ? { gpuPause: o.gpuPause } : {}),
      ...(o.pauseOnBattery !== undefined ? { pauseOnBattery: o.pauseOnBattery } : {}),
    });
    return { ix, probes: () => gpuProbes };
  };

  it("pauses for a busy GPU unless the tier runs on the CPU", async () => {
    expect(await indexer({ gpu: 90 }).ix.pauseReason()).toBe("gpu");
    expect(await indexer({ gpu: 10 }).ix.pauseReason()).toBeNull();
    const cpu = indexer({ gpu: 90, gpuPause: false });
    expect(await cpu.ix.pauseReason()).toBeNull();
    expect(cpu.probes()).toBe(0);
  });

  it("pauses on battery only when switched on", async () => {
    expect(await indexer({ battery: true, pauseOnBattery: true }).ix.pauseReason()).toBe("battery");
    expect(await indexer({ battery: true }).ix.pauseReason()).toBeNull();
  });
});

describe("daemon.log rotation", () => {
  it("moves a large log aside before the daemon opens it", () => {
    const vbs = startupScript("C:\\repo", "C:\\data\\daemon.log", 1000);
    const rotate = vbs.indexOf("fso.CopyFile");
    expect(vbs).toContain('logFile = "C:\\data\\daemon.log"');
    expect(vbs).toContain("Size > 1000 Then");
    expect(vbs).toContain('fso.CopyFile logFile, logFile & ".old", True');
    expect(rotate).toBeGreaterThan(0);
    expect(rotate).toBeLessThan(vbs.indexOf("WScript.Shell"));
  });
});
