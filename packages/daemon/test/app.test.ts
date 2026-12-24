import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRoots, findFolder, friendlyProblem, newSetupState, untilDone } from "../src/app.ts";
import { loadDaemonConfig, writeAppConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { forgetOutside, scan } from "../src/ingest/index.ts";
import { startServer } from "../src/serve.ts";

const dir = () => mkdtempSync(join(tmpdir(), "lsd-app-"));

describe("installed app setup", () => {
  it("checks folders sent by the popup", () => {
    const d = dir();
    expect(checkRoots([d, d.toUpperCase()])).toHaveLength(process.platform === "linux" ? 2 : 1);
    expect(() => checkRoots([])).toThrow(/at least one/);
    expect(() => checkRoots("x")).toThrow(/list/);
    expect(() => checkRoots(["relative"])).toThrow(/full paths/);
    expect(() => checkRoots([join(d, "nope")])).toThrow(/not found/);
    // An unplugged drive that is already in use stays allowed.
    expect(checkRoots([join(d, "nope")], [join(d, "nope")])).toHaveLength(1);
  });

  it("finds a typed, pasted or dropped folder", () => {
    const d = dir();
    writeFileSync(join(d, "a.txt"), "x");
    for (const t of [d, `"${d}"`, `  ${d}  `, d + "/", d.replaceAll("\\", "/")]) expect(findFolder(t)).toEqual({ path: d });
    process.env.LSD_TEST_DIR = d;
    expect(findFolder("%LSD_TEST_DIR%")).toEqual({ path: d });
    delete process.env.LSD_TEST_DIR;
    expect(findFolder("~")).toHaveProperty("path");
    expect(findFolder(join(d, "a.txt"))).toEqual({ problem: "a.txt is a file. Add the folder it's in instead." });
    expect(findFolder(join(d, "nope"))).toMatchObject({ problem: expect.stringMatching(/^Can't find/) });
    for (const t of ["Pictures", "..\\x"]) expect(findFolder(t)).toMatchObject({ problem: expect.stringMatching(/full path/) });
    for (const t of ["", '""', null, 3]) expect(findFolder(t)).toMatchObject({ problem: expect.stringMatching(/first/) });
  });

  it("saves folders without losing other settings", () => {
    const f = join(dir(), "config.yaml");
    writeAppConfig(null, f);
    expect(loadDaemonConfig(f).models.tier).toBe("auto");
    writeFileSync(f, "# mine\nport: 8123\n");
    const d = dir();
    writeAppConfig([d], f);
    expect(loadDaemonConfig(f)).toMatchObject({ port: 8123, roots: [d] });
    writeAppConfig(null, f);
    expect(readFileSync(f, "utf8")).toMatch(/# mine\nport: 8123/);
    expect(readFileSync(f, "utf8")).not.toMatch(/roots/);
  });

  it("explains problems in plain words and keeps trying", async () => {
    expect(friendlyProblem(new TypeError("fetch failed"))).toMatch(/internet/);
    expect(friendlyProblem(Object.assign(new Error("write"), { code: "ENOSPC" }))).toMatch(/disk is full/);
    expect(friendlyProblem(new Error("boom"))).not.toMatch(/boom/);
    let n = 0;
    const waits: number[] = [];
    const r = await untilDone(async () => (++n < 4 ? Promise.reject(new Error("x")) : "ok"), () => {}, async (ms) => void waits.push(ms));
    expect(r).toBe("ok");
    expect(waits).toEqual([5_000, 10_000, 20_000]);
  });

  it("stops finding files from a removed folder and restores them when it comes back", async () => {
    const [a, b] = [dir(), dir()];
    writeFileSync(join(a, "a.txt"), "alpha");
    mkdirSync(join(b, "sub"));
    writeFileSync(join(b, "sub", "b.txt"), "beta");
    const db = openDb(":memory:");
    await scan(db, { roots: [a, b], excludeDirs: [] });
    expect(forgetOutside(db, [a])).toBe(1);
    expect(db.prepare("SELECT count(*) n FROM files WHERE deleted_at IS NULL").get()).toEqual({ n: 1 });
    expect((await scan(db, { roots: [a, b], excludeDirs: [] })).restored).toBe(1);
  });

  it("answers before any model is loaded, reports setup, and takes the folder choice", async () => {
    const state = newSetupState("welcome");
    let got: unknown;
    const apply = (r: unknown) => {
      if (!Array.isArray(r)) throw new Error("roots must be a list");
      got = r;
    };
    const o = { db: openDb(":memory:"), embedder: null, token: "t", port: 0, popup: { roots: ["r"], hotkey: "Alt+Space" }, setup: { state: () => state, defaults: () => [], find: findFolder, apply } };
    const { server, port } = await startServer(o);
    const call = (p: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers: { authorization: "Bearer t" } });
    expect(await (await call("/setup")).json()).toMatchObject({ phase: "welcome", roots: ["r"] });
    expect(await (await call("/status")).json()).toMatchObject({ indexer: "off", setup: { phase: "welcome" } });
    expect((await call("/search?q=hello")).status).toBe(200);
    expect((await call("/setup", { method: "POST", body: "{}" })).status).toBe(400);
    const d = dir();
    expect(await (await call("/setup/folder", { method: "POST", body: JSON.stringify({ path: d }) })).json()).toEqual({ path: d });
    expect(got).toBeUndefined(); // checking a folder saves nothing
    expect((await call("/setup", { method: "POST", body: '{"roots":["x"]}' })).status).toBe(204);
    expect(got).toEqual(["x"]);
    // A second daemon on the same port fails instead of hanging.
    await expect(startServer({ ...o, port })).rejects.toMatchObject({ code: "EADDRINUSE" });
    server.close();
  });
});
