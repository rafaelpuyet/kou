// Pure fs implementation (no shell or external deps).
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { truncate } from "../context/context.js";
import { globToRegExp } from "./glob.js";

export const PRUNED_DIRS: readonly string[] = [
  ".git", "node_modules", "dist", "build", ".next", ".turbo", ".svelte-kit",
  "__pycache__", ".venv", "venv", "env", "target", ".idea", ".vscode",
  ".archive", "coverage", ".cache",
];

export const MAX_BYTES_PER_FILE = 5_000_000;
export const MAX_LINE_TEXT = 500;

export interface SearchOptions {
  root?: string;
  dataDir?: string;
  query: string;
  regex?: boolean;
  glob?: string;
  ignoreCase?: boolean;
  limit?: number;
  onlyNames?: boolean;
  pruned?: readonly string[];
}

export interface FileMatch {
  path: string;
  line?: number;
  text?: string;
}

export interface SearchResult {
  total: number;
  truncated: boolean;
  skippedLarge: number;
  matches: FileMatch[];
}

export function matcher(query: string, regex: boolean, ignoreCase: boolean): (s: string) => boolean {
  if (regex) {
    const re = new RegExp(query, ignoreCase ? "i" : "");
    return (s) => re.test(s);
  }
  if (ignoreCase) {
    const q = query.toLowerCase();
    return (s) => s.toLowerCase().includes(q);
  }
  return (s) => s.includes(query);
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export async function searchFiles(opts: SearchOptions): Promise<SearchResult> {
  const rootDir = opts.root ?? ".";
  // A path that does not exist is an error, not an empty result: "nothing matched" and
  // "nothing is here" must be distinguishable.
  const rootStat = await stat(rootDir).catch(() => null);
  if (rootStat === null) throw new Error(`search path does not exist: ${rootDir}`);
  if (!rootStat.isDirectory()) throw new Error(`search path is not a directory: ${rootDir}`);
  const limit = opts.limit ?? 50;
  const pruned = new Set(opts.pruned ?? PRUNED_DIRS);
  const ignoreCase = opts.ignoreCase ?? false;
  const matchFn = matcher(opts.query, opts.regex ?? false, ignoreCase);
  const glob = opts.glob !== undefined && opts.glob !== "" ? opts.glob : null;
  const globRe = glob !== null ? globToRegExp(glob) : null;
  const globHasSlash = glob?.includes("/") === true;
  const matches: FileMatch[] = [];
  let truncated = false;
  let skippedLarge = 0;

  const onlyNames = opts.onlyNames ?? false;

  const walk = async (dir: string): Promise<void> => {
    if (truncated) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (truncated) return;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (pruned.has(e.name)) continue;
        await walk(abs);
        continue;
      }
      // Never following links keeps the walker inside the root.
      if (e.isSymbolicLink()) continue;
      if (!e.isFile()) continue;
      const rel = relative(rootDir, abs);
      // The walk reports platform-native paths; the glob engine only speaks `/`.
      const relForGlob = rel.split(sep).join("/");
      // Glob dialect, gitignore-style: a slash makes it root-relative.
      if (globRe !== null && !globRe.test(globHasSlash ? relForGlob : e.name)) continue;
      if (onlyNames) {
        if (matchFn(rel)) {
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
          matches.push({ path: rel });
        }
        continue;
      }
      const st = await stat(abs).catch(() => null);
      if (st === null) continue;
      if (st.size > MAX_BYTES_PER_FILE) {
        skippedLarge++;
        continue;
      }
      const buf = await readFile(abs).catch(() => null);
      if (buf === null || isBinary(buf)) continue;
      const lines = buf.toString("utf-8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (matchFn(line)) {
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
          const text = truncate(line.replace(/[ \t\r]+$/, ""), MAX_LINE_TEXT);
          matches.push({
            path: rel,
            line: i + 1,
            text,
          });
        }
      }
    }
  };

  await walk(rootDir);
  return {
    total: matches.length,
    truncated,
    skippedLarge,
    matches,
  };
}
