// Per-profile skills dir with a shared (bundled) fallback.
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";


export type SkillsPath = string | readonly string[];


export function skillDirsOf(p: SkillsPath): string[] {
  return typeof p === "string" ? [p] : [...p];
}


export function primarySkillDir(p: SkillsPath): string {
  return skillDirsOf(p)[0] ?? "";
}


export function skillsDirsFor(profileRoot: string, sharedDir: string): string[] {
  const primary = join(profileRoot, "skills");
  return primary === sharedDir ? [primary] : [primary, sharedDir];
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Bundled skills next to the source or compiled tree (the packaged server keeps them beside
 * dist/), falling back to <cwd>/skills for code volumes and installations whose assets stay put. */
export function productSkillsDir(fromUrl: string = import.meta.url, cwd: string = process.cwd()): string {
  let dir = dirname(fileURLToPath(fromUrl));
  let moduleDir: string | null = null;
  for (let depth = 0; depth < 4; depth += 1) {
    if (basename(dir) === "src" || basename(dir) === "dist") {
      moduleDir = join(dirname(dir), "skills");
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const cwdDir = resolve(cwd, "skills");
  if (moduleDir !== null && existsSync(moduleDir) && isDir(moduleDir)) return moduleDir;
  return cwdDir;
}
