// Writes THIRD-PARTY-NOTICES.txt for the installer: the licence of everything it contains. Throws when
// a package has no licence, or one that would put its own terms on the whole app (GPL, AGPL).
// Called by build-runtime.mjs; crates are included when cargo is installed (always in CI).

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const LICENCE_FILE = /^(licen[cs]e|copying|notice|copyright|unlicense|third.?party.?notices)/i;

/** False for licences that would cover the whole app; a choice ("MIT OR GPL-2.0") is fine. */
export function licenceOk(id) {
  if (!id?.trim() || /^(unknown|unlicensed)$/i.test(id.trim())) return false;
  const strong = (s) => /(^|[^L])GPL|AFFERO|GNU GENERAL PUBLIC|NONCOMMERCIAL/i.test(s);
  return id.split(/\s+OR\s+|\//).some((part) => !strong(part));
}

const isFile = (p) => existsSync(p) && statSync(p).isFile();
const textsIn = (dir, deep = false) =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: deep })
        .filter((f) => (deep || LICENCE_FILE.test(basename(f))) && isFile(join(dir, f)))
        .map((f) => readFileSync(join(dir, f), "utf8").trim())
    : [];

function nodePackage(dir) {
  const p = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const id = typeof p.license === "string" ? p.license : p.license?.type;
  return { name: p.name, version: p.version, id, texts: textsIn(dir) };
}

function nodePackages(dir) {
  const found = [];
  for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
    if (!e.isDirectory()) continue;
    const p = join(dir, e.name);
    if (e.name.startsWith("@")) {
      found.push(...nodePackages(p));
      continue;
    }
    if (existsSync(join(p, "package.json"))) found.push(nodePackage(p));
    found.push(...nodePackages(join(p, "node_modules")));
  }
  return found;
}

function pythonPackages(site) {
  return readdirSync(site)
    .filter((d) => d.endsWith(".dist-info") && !d.startsWith("lsworker-"))
    .map((d) => {
      const head = readFileSync(join(site, d, "METADATA"), "utf8").split(/\r?\n\r?\n/)[0];
      const field = (k) => [...head.matchAll(new RegExp(`^${k}: (.+)$`, "gm"))].map((m) => m[1].trim());
      const id = field("License-Expression")[0] ?? field("License")[0] ?? field("Classifier").filter((c) => c.startsWith("License")).map((c) => c.split("::").at(-1).trim()).join(", ");
      const top = join(site, d, "top_level.txt");
      const modules = existsSync(top) ? readFileSync(top, "utf8").split(/\s+/).filter(Boolean) : [];
      const texts = [...textsIn(join(site, d)), ...textsIn(join(site, d, "licenses"), true)];
      if (!texts.length) for (const m of modules) texts.push(...textsIn(join(site, m)));
      return { name: field("Name")[0], version: field("Version")[0], id, texts };
    });
}

function crates(tauriDir) {
  let out;
  try {
    out = execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", "x86_64-pc-windows-msvc"], { cwd: tauriDir, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] });
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    if (process.env.CI) throw new Error("cargo is needed to list the crate licences");
    console.log("no cargo here: the notices leave out the popup's Rust crates");
    return [];
  }
  return JSON.parse(out)
    .packages.filter((p) => p.source)
    .map((p) => ({ name: p.name, version: p.version, id: p.license ?? (p.license_file ? "see text" : ""), texts: textsIn(dirname(p.manifest_path)) }));
}

const LLAMA_CPP = `MIT License

Copyright (c) 2023-2026 The ggml authors

${readFileSync(join(import.meta.dirname, "..", "LICENSE"), "utf8").split(/\r?\n/).slice(4).join("\n").trim()}`;

export async function writeNotices({ root, out, bundledNode }) {
  const res = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
  if (!res.ok) throw new Error(`Node's licence: HTTP ${res.status}`);
  const py = join(out, "python");
  const all = [
    { name: "Node.js", version: process.version, id: "MIT", texts: [(await res.text()).trim()] },
    { name: "Python", version: "3.12", id: "PSF-2.0", texts: [readFileSync(join(py, "LICENSE.txt"), "utf8").trim()] },
    { name: "llama.cpp", version: "", id: "MIT", texts: [LLAMA_CPP] },
    ...nodePackages(join(out, "app", "node_modules")),
    ...bundledNode.map(nodePackage),
    ...pythonPackages(join(py, "Lib", "site-packages")),
    ...crates(join(root, "ui", "src-tauri")),
  ];
  const bad = all.filter((p) => !licenceOk(p.id));
  if (bad.length) throw new Error(`Can't ship these under MIT: ${bad.map((p) => `${p.name} (${p.id || "no licence"})`).join(", ")}`);

  const unique = [...new Map(all.map((p) => [`${p.name} ${p.version}`.trim(), p])).entries()].sort(([a], [b]) => a.localeCompare(b, "en"));
  // Many packages share a text word for word: print each once, under everything it covers.
  const byText = new Map();
  for (const [title, p] of unique) for (const t of p.texts) byText.set(t, [...(byText.get(t) ?? []), title]);
  const rule = "=".repeat(80);
  const text = [
    "local-search is under the MIT licence (LICENSE.txt). It includes the software below, unmodified,",
    "each under its own licence. The source of the MPL-2.0 and LGPL parts (such as certifi, tqdm and",
    "GEOS, a separate DLL inside shapely) is available from PyPI, crates.io and https://libgeos.org.",
    "Microsoft's Visual C++ runtime files are redistributed under the Visual Studio licence terms.",
    "The AI models are not included: they are downloaded on first run under their own terms.",
    "",
    ...unique.map(([title, p]) => `${title}: ${p.id.slice(0, 120)}`),
    ...[...byText].flatMap(([t, titles]) => ["", rule, titles.join(", "), rule, "", t]),
    "",
  ].join("\n");
  writeFileSync(join(out, "THIRD-PARTY-NOTICES.txt"), text);
  copyFileSync(join(root, "LICENSE"), join(out, "LICENSE.txt"));
  console.log(`licences ok: ${unique.length} packages, ${unique.filter(([, p]) => !p.texts.length).length} without a licence text of their own`);
}
