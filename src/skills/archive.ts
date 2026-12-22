// Skill archive: reversible by design (archived skills come back).
import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isValidSkillName } from "./name.js";

export const ARCHIVE_DIR = ".archive";

interface ArchivedEntry {
  dir: string;
  stamp: string;
}


async function archivedEntries(root: string, name: string): Promise<ArchivedEntry[]> {
  if (!isValidSkillName(name)) return [];
  let entries: string[] = [];
  try {
    const list = await readdir(join(root, ARCHIVE_DIR), { withFileTypes: true });
    entries = list.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const re = new RegExp(`^${name}(?:-(\\d{4}-\\d{2}-\\d{2}T.*))?$`);
  return entries
    .map((dir) => {
      const m = re.exec(dir);
      return m ? { dir, stamp: m[1] ?? "" } : null;
    })
    .filter((x): x is ArchivedEntry => x !== null)
    .sort((a, b) => b.stamp.localeCompare(a.stamp));
}

/** Restores archived skill to active library; curator owns this transition. */
export async function restoreArchivedSkill(skillsDir: string, name: string): Promise<string | null> {
  const root = resolve(skillsDir);
  const hit = (await archivedEntries(root, name))[0];
  if (hit === undefined) return null;
  const dest = join(root, name);
  const target = join(dest, "SKILL.md");

  try {
    if ((await stat(target)).isFile()) return target;
  } catch {

  }
  try {
    await mkdir(root, { recursive: true });
    await rename(join(root, ARCHIVE_DIR, hit.dir), dest);
    return target;
  } catch {

    try {
      if ((await stat(target)).isFile()) return target;
    } catch {

    }
    return null;
  }
}


export async function listArchived(skillsDir: string): Promise<string[]> {
  const root = resolve(skillsDir);
  let entries: string[] = [];
  try {
    const list = await readdir(join(root, ARCHIVE_DIR), { withFileTypes: true });
    entries = list.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const dir of entries) {
    const name = dir.replace(/-\d{4}-\d{2}-\d{2}T.*$/, "");
    if (isValidSkillName(name)) names.add(name);
  }
  return [...names];
}

