
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { extractFrontmatter, validateSkill } from "./index.js";
import { isValidSkillName } from "./name.js";
import { ARCHIVE_DIR } from "./archive.js";
import { skillDirsOf, type SkillsPath } from "./locate.js";

type SkillState = "active" | "archived";

interface SkillCard {
  skill: string;
  state: SkillState;
  valid: boolean;
  version: string | null;
  description: string | null;
  reason: string | null;
}


function fieldOf(fields: Record<string, string> | undefined, field: string): string | null {
  const v = fields?.[field];
  return v === undefined || v === "" ? null : v;
}

async function isFile(path: string): Promise<boolean> {
  try {
    const st = await stat(path);
    return st.isFile();
  } catch {
    return false;
  }
}


export async function listSkills(skillsPath: SkillsPath): Promise<{ skills: SkillCard[] }> {
  const cards = new Map<string, SkillCard>();
  for (const dir of skillDirsOf(skillsPath)) {
    for (const card of await listInDir(resolve(dir))) {
      if (!cards.has(card.skill)) cards.set(card.skill, card);
    }
  }
  const sorted = [...cards.values()].sort((a, b) => a.skill.localeCompare(b.skill));
  return { skills: sorted };
}

async function listInDir(root: string): Promise<SkillCard[]> {
  let children: Array<{ name: string; isDir: boolean }> = [];
  try {
    const entries = await readdir(root, { withFileTypes: true });
    children = entries.map((e) => ({ name: e.name, isDir: e.isDirectory() }));
  } catch {
    return [];
  }
  const cards = new Map<string, SkillCard>();
  for (const h of children) {
    if (h.name === ARCHIVE_DIR) continue;
    if (!h.isDir) continue;
    if (!isValidSkillName(h.name)) continue;
    const dest = join(root, h.name, "SKILL.md");
    if (!(await isFile(dest))) continue;
    const content = await readFile(dest, "utf-8").catch(() => null);
    const v = content === null ? null : validateSkill(content, h.name);
    const fields = content === null ? undefined : extractFrontmatter(content.replace(/^\uFEFF/, ""))?.fields;
    const card: SkillCard = {
      skill: h.name,
      state: "active",
      valid: v?.ok ?? false,
      version: fieldOf(fields, "version"),
      description: fieldOf(fields, "description"),
      reason: null,
    };
    cards.set(h.name, card);
  }

  const base = join(root, ARCHIVE_DIR);
  let archivedDirs: string[] = [];
  try {
    const entries = await readdir(base, { withFileTypes: true });
    archivedDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    archivedDirs = [];
  }
  for (const h of archivedDirs) {
    const real = h.replace(/-\d{4}-\d{2}-\d{2}T.*$/, "");
    if (!isValidSkillName(real)) continue;
    if (cards.has(real)) continue;
    const dest = join(base, h, "SKILL.md");
    const content = (await isFile(dest)) ? await readFile(dest, "utf-8").catch(() => null) : null;
    const v = content === null ? null : validateSkill(content, real);
    const fields = content === null ? undefined : extractFrontmatter(content.replace(/^\uFEFF/, ""))?.fields;
    const card: SkillCard = {
      skill: real,
      state: "archived",
      valid: v?.ok ?? false,
      version: fieldOf(fields, "version"),
      description: fieldOf(fields, "description"),
      reason: null,
    };
    cards.set(real, card);
  }

  return [...cards.values()];
}
