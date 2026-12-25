import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkIgnore, checkIgnoreList, checkRoots, findFolder, friendlyProblem, newSetupState, untilDone } from "../src/app.ts";
import { DEFAULT_EXCLUDES, loadDaemonConfig, writeAppConfig, writeIgnore } from "../src/config.ts";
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

  it("checks entries for the never-search list", () => {
    const d = dir();
    writeFileSync(join(d, "a.txt"), "x");
    for (const [t, entry] of [[".psd", ".psd"], ["*.PSD", ".PSD"], ["log", ".log"], ["Old stuff", "Old stuff"], ["draft-*", "draft-*"], [`"${d}"`, d], [join(d, "a.txt"), join(d, "a.txt")]]) {
      expect(checkIgnore(t)).toEqual({ entry });
    }
    for (const t of ["", "*", "*.*", ".", "a?b", "x/y", join(d, "nope")]) expect(checkIgnore(t)).toHaveProperty("problem");
    expect(() => checkIgnoreList(["*"])).toThrow();
    expect(() => checkIgnoreList("x")).toThrow();
  });

  it("saves the never-search list as changes to the built-in one", () => {
    const f = join(dir(), "config.yaml");
    writeFileSync(f, "port: 8123\nexcludeDirs:\n  - Mine\n");
    const list = [...loadDaemonConfig(f).excludeDirs.filter((e) => e !== "build"), ".log"];
    writeIgnore(list, f);
    const c = loadDaemonConfig(f);
    expect(c.port).toBe(8123);
    expect(c.excludeDirs).toEqual(list);
    expect(readFileSync(f, "utf8")).not.toMatch(/node_modules/); // built-in entries aren't copied
    writeIgnore(DEFAULT_EXCLUDES, f);
    expect(loadDaemonConfig(f).excludeDirs).toEqual(DEFAULT_EXCLUDES);
    expect(readFileSync(f, "utf8")).toBe("port: 8123\n");
  });

  it("never searches listed types, names, folders and files, and restores them when unlisted", async () => {
    const a = dir();
    for (const p of ["keep.txt", "note.log", "draft-1.txt", "one.txt", "Old/x.txt", "sub/Old/y.txt", "sub/z.txt", "Secret/s.txt"]) {
      mkdirSync(join(a, p, ".."), { recursive: true });
      writeFileSync(join(a, p), p);
    }
    const db = openDb(":memory:");
    const live = () => (db.prepare("SELECT path FROM files WHERE deleted_at IS NULL ORDER BY path").all() as { path: string }[]).map((r) => r.path.slice(a.length + 1).replaceAll("\\", "/"));
    await scan(db, { roots: [a], excludeDirs: [] });
    expect(live()).toHaveLength(8);
    const list = [".LOG", "draft-*", "old", join(a, "one.txt"), join(a, "Secret")];
    expect(forgetOutside(db, [a], list)).toBe(6);
    expect(live()).toEqual(["keep.txt", "sub/z.txt"]);
    const again = await scan(db, { roots: [a], excludeDirs: list });
    expect([again.added, again.restored, again.tombstoned]).toEqual([0, 0, 0]); // scan and forget agree
    expect((await scan(db, { roots: [a], excludeDirs: [] })).restored).toBe(6);
  });

  it("answers before any model is loaded, reports setup, and takes the folder choice", async () => {
    const state = newSetupState("welcome");
    let got: unknown;
    const apply = (r: unknown) => {
      if (!Array.isArray(r)) throw new Error("roots must be a list");
      got = r;
    };
    const o = { db: openDb(":memory:"), embedder: null, token: "t", port: 0, popup: { roots: ["r"], hotkey: "Alt+Space" }, setup: { state: () => state, defaults: () => [], find: findFolder, ignored: () => ({ ignore: ["a"], ignoreDefaults: ["b"] }), checkIgnore, apply } };
    const { server, port } = await startServer(o);
    const call = (p: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers: { authorization: "Bearer t" } });
    expect(await (await call("/setup")).json()).toMatchObject({ phase: "welcome", roots: ["r"], ignore: ["a"], ignoreDefaults: ["b"] });
    expect(await (await call("/setup/ignore", { method: "POST", body: '{"text":"*.psd"}' })).json()).toEqual({ entry: ".psd" });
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
