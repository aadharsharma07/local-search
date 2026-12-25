import { join, relative, sep } from "node:path";

/**
 * The "never search" list. One entry is one of:
 *   .psd            files of that type (or a file or folder with exactly that name, like .git)
 *   node_modules    any file or folder with that name; * stands for anything (draft-*)
 *   C:\Games\Saves  that folder or file only
 * Matching ignores case.
 */
export type Ignore = (name: string, fullPath: string) => boolean;

const clean = (s: string) => s.normalize("NFC").toLowerCase();
export const isPathEntry = (e: string) => /[\\/]/.test(e);

export function compileIgnore(entries: string[]): Ignore {
  const names = new Set<string>();
  const types: string[] = [];
  const patterns: RegExp[] = [];
  const paths = new Set<string>();
  for (const raw of entries) {
    const e = clean(raw);
    if (isPathEntry(e)) paths.add(e.replaceAll("/", sep));
    else if (e.includes("*")) patterns.push(new RegExp(`^${e.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
    else {
      names.add(e);
      if (e.startsWith(".")) types.push(e);
    }
  }
  return (name, fullPath) => {
    const n = clean(name);
    return names.has(n) || types.some((t) => n.endsWith(t)) || patterns.some((p) => p.test(n)) || (paths.size > 0 && paths.has(clean(fullPath)));
  };
}

/** True when `path`, or a folder between it and `root`, is on the list. The root itself never is. */
export function ignoredUnder(root: string, path: string, ignore: Ignore): boolean {
  let at = root;
  for (const part of relative(root, path).split(sep)) {
    at = join(at, part);
    if (ignore(part, at)) return true;
  }
  return false;
}
