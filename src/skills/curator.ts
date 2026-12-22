// Passive curator (deterministic, no LLM): archives unused, reactivates used. Never deletes.
import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertSkillName } from "./index.js";
import { ARCHIVE_DIR } from "./archive.js";
import { readProductManifest } from "./product.js";

interface CuratorOptions {
  staleAfterDays?: number;
  archiveAfterDays?: number;
  now?: Date;
}

interface CuratorResult {
  markedStale: string[];
  archived: string[];
  reactivated: string[];
  reviewed: number;
}

const DEFAULT_STALE_DAYS = 14;
const DEFAULT_ARCHIVE_DAYS = 30;
const stale = new Set<string>();

function daysToMs(d: number): number {
  return d * 24 * 60 * 60 * 1000;
}

async function lastTouchedMs(skillDir: string): Promise<number> {
  try {
    const dir = await stat(skillDir);
    const file = await stat(join(skillDir, "SKILL.md"));
    return Math.max(dir.mtimeMs, file.mtimeMs);
  } catch {
    return 0;
  }
}

export async function pruneSkills(skillsDir: string, opts: CuratorOptions = {}): Promise<CuratorResult> {
  const root = resolve(skillsDir);
  const now = opts.now ?? new Date();
  const staleMs = daysToMs(opts.staleAfterDays ?? DEFAULT_STALE_DAYS);
  const archiveMs = daysToMs(opts.archiveAfterDays ?? DEFAULT_ARCHIVE_DAYS);
  const res: CuratorResult = {
    markedStale: [],
    archived: [],
    reactivated: [],
    reviewed: 0,
  };
  let dirs: string[] = [];
  try {
    const entries = await readdir(root, { withFileTypes: true });
    dirs = entries.filter((e) => e.isDirectory() && e.name !== ARCHIVE_DIR).map((e) => e.name);
  } catch {
    return res;
  }
  // Product skills are not the curator's material.
  const product = new Set(Object.keys(await readProductManifest(root)));
  for (const name of dirs) {
    if (product.has(name)) continue;
    try {
      assertSkillName(name);
    } catch {
      continue;
    }
    const skillDir = join(root, name);
    try {
      const st = await stat(join(skillDir, "SKILL.md"));
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    res.reviewed++;
    const key = `${root}\0${name}`;
    const anchorMs = await lastTouchedMs(skillDir);
    if (!Number.isFinite(anchorMs) || anchorMs === 0) continue;
    const age = Math.max(0, now.getTime() - anchorMs);
    if (age >= archiveMs) {
      try {
        const stamp = now.toISOString().replace(/[:.]/g, "-");
        const archiveDest = join(root, ARCHIVE_DIR);
        await mkdir(archiveDest, { recursive: true });
        await rename(skillDir, join(archiveDest, `${name}-${stamp}`));
        stale.delete(key);
        res.archived.push(name);
      } catch {
        // Another pass may have moved it first.
      }
    } else if (age >= staleMs) {
      if (!stale.has(key)) {
        stale.add(key);
        res.markedStale.push(name);
      }
    } else if (stale.delete(key)) {
      res.reactivated.push(name);
    }
  }
  return res;
}
