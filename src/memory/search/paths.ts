// Memory notes live at the root of the memory folder, the journal under `<memory>/journal/`;
// the derived index lives outside both, under `.cache/`.
import { join, resolve } from "node:path";
import { memoryDirFor, profileDir, type MemoryOptions } from "../loader.js";

export function isExcludedDir(name: string): boolean {
  return name.startsWith(".") || name === "node_modules";
}

interface SearchPaths {
  memoryRoot: string;
  journalRoot: string;
  profileRoot: string;
  /** The state root, so a hit opens with `read` as returned. */
  profileBase: string;
  dbPath: string;
}

export function searchPathsFor(dataDir: string, opts?: MemoryOptions): SearchPaths {
  const memoryRoot = memoryDirFor(dataDir, opts);
  const indexDir = join(resolve(dataDir), ".cache", "memory-search", "default");
  return {
    memoryRoot,
    journalRoot: join(memoryRoot, "journal", "default"),
    profileRoot: profileDir(dataDir),
    profileBase: resolve(dataDir),
    dbPath: join(indexDir, "index.sqlite"),
  };
}
