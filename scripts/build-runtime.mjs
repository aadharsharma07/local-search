// Builds dist-runtime/: everything the installed app needs to run the daemon on a PC with no
// developer tools. The popup's installer packs this folder as its "runtime" resource.
//
//   dist-runtime/local-search-daemon.exe   Node, renamed so Task Manager shows what it is
//   dist-runtime/app/lsd.mjs               the daemon, bundled to one file
//   dist-runtime/app/node_modules          native modules (SQLite, llama.cpp for CPU and Vulkan)
//   dist-runtime/python                    Python with the extraction worker and OCR
//   dist-runtime/THIRD-PARTY-NOTICES.txt   licences of all of it (the build stops on GPL or AGPL)
//
// Needs Node 24, pnpm install done, and uv (https://docs.astral.sh/uv). Windows only.
// --daemon-only rebuilds just app/lsd.mjs in an existing dist-runtime (seconds instead of minutes).

import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { writeNotices } from "./licenses.mjs";

if (process.platform !== "win32") throw new Error("The app is built on Windows.");
const root = resolve(import.meta.dirname, "..");
const out = join(root, "dist-runtime");
const daemon = join(root, "packages", "daemon");
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"], cwd: root, ...opts });
const rm = (...p) => rmSync(join(...p), { recursive: true, force: true });

const daemonOnly = process.argv.includes("--daemon-only");
if (!daemonOnly) rm(out);
mkdirSync(join(out, "app"), { recursive: true });

console.log("1/4 daemon");
const { build } = createRequire(join(daemon, "package.json"))("esbuild");
const bundle = await build({
  metafile: true,
  entryPoints: [join(daemon, "src", "cli.ts")],
  outfile: join(out, "app", "lsd.mjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["better-sqlite3", "sqlite-vec", "node-llama-cpp"],
  define: { "process.env.LSD_PACKAGED": '"1"' },
  // Bundled CommonJS packages call require() for Node built-ins.
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});

if (daemonOnly) process.exit(0);

console.log("2/4 native modules");
const deploy = join(out, "deploy");
run("pnpm", ["--filter", "@local-search/daemon", "deploy", "--prod", "--config.force-legacy-deploy=true", "--prefer-offline", "--config.node-linker=hoisted", deploy], { shell: true });
const mods = join(out, "app", "node_modules");
cpSync(join(deploy, "node_modules"), mods, { recursive: true, dereference: true });
rm(deploy);
// deploy marks the whole workspace as production-only, and the next pnpm command would then remove the
// build tools (tauri, vite). A normal install puts that right.
run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { shell: true });
// Vulkan covers NVIDIA, AMD and Intel; the CUDA build alone is over 500 MB.
for (const d of readdirSync(join(mods, "@node-llama-cpp"))) if (!["win-x64", "win-x64-vulkan"].includes(d)) rm(mods, "@node-llama-cpp", d);
rm(mods, "node-llama-cpp", "llama", "gitRelease.bundle"); // llama.cpp sources; the rest is small and the loader reads it
rm(mods, "better-sqlite3", "deps");
rm(mods, "better-sqlite3", "src");
const rel = join(mods, "better-sqlite3", "build");
for (const f of existsSync(rel) ? readdirSync(rel) : []) if (f !== "Release") rm(rel, f);
for (const f of existsSync(join(rel, "Release")) ? readdirSync(join(rel, "Release")) : []) if (f !== "better_sqlite3.node") rm(rel, "Release", f);
for (const d of [".bin", ".pnpm", "typescript", "chrono-node", "yaml"]) rm(mods, d); // unused or bundled

console.log("3/4 Node and Python");
copyFileSync(process.execPath, join(out, "local-search-daemon.exe"));
run("uv", ["python", "install", "3.12"]);
const base = execFileSync("uv", ["python", "find", "--managed-python", "--no-project", "3.12"], { encoding: "utf8", cwd: out }).trim();
const home = execFileSync(base, ["-c", "import sys; print(sys.base_prefix)"], { encoding: "utf8" }).trim();
const py = join(out, "python");
cpSync(home, py, { recursive: true, dereference: true });
run("uv", ["pip", "install", "--python", join(py, "python.exe"), "--break-system-packages", "--link-mode", "copy", "--constraint", join(root, "worker", "constraints.txt"), `${join(root, "worker")}[ocr,windows]`]);
rm(root, "worker", "build"); // left behind by the package build
for (const d of ["include", "libs", "tcl", "Scripts", "Lib/test", "Lib/idlelib", "Lib/tkinter", "Lib/ensurepip", "Lib/turtledemo", "Lib/site-packages/pip"]) rm(py, d);
const cv2 = join(py, "Lib", "site-packages", "cv2");
for (const f of existsSync(cv2) ? readdirSync(cv2) : []) if (/^opencv_videoio_ffmpeg/.test(f)) rm(cv2, f); // video only

console.log("4/4 Visual C++ runtime");
// Fresh Windows installs lack these; app-local copies are the supported way to ship them.
const sys = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
for (const f of ["msvcp140.dll", "msvcp140_1.dll", "msvcp140_2.dll", "vcruntime140.dll", "vcruntime140_1.dll", "vcomp140.dll"]) {
  if (!existsSync(join(sys, f))) continue;
  copyFileSync(join(sys, f), join(out, f));
  copyFileSync(join(sys, f), join(py, f));
}

console.log("licences");
// Packages esbuild and vite folded into our own files.
const folded = new Set(
  Object.keys(bundle.metafile.inputs)
    .map((f) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(f.replaceAll("\\", "/"))?.[1])
    .filter(Boolean)
    .map((d) => resolve(d)),
);
folded.add(join(root, "ui", "node_modules", "@tauri-apps", "api"));
await writeNotices({ root, out, bundledNode: [...folded] });

let bytes = 0;
let files = 0;
let longest = 0;
for (const f of readdirSync(out, { recursive: true })) {
  const s = statSync(join(out, f));
  if (!s.isFile()) continue;
  if (/__pycache__/.test(f)) {
    rmSync(join(out, f));
    continue;
  }
  bytes += s.size;
  files++;
  longest = Math.max(longest, f.length);
}
console.log(`dist-runtime: ${Math.round(bytes / 1024 ** 2)} MB, ${files} files, longest path ${longest} characters`);
