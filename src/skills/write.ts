import { resolve, sep } from "node:path";
import { isValidSkillName } from "./name.js";
import { skillDirsOf, type SkillsPath } from "./locate.js";

interface SkillWriteTarget {
  name: string;
}

function fold(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}


export function skillWriteTarget(
  absPath: string,
  skillsPath: SkillsPath | undefined,
): SkillWriteTarget | null {
  if (skillsPath === undefined) return null;
  const target = resolve(absPath);
  if ((target.split(/[\\/]/).pop() ?? "") !== "SKILL.md") return null;
  for (const dir of skillDirsOf(skillsPath)) {
    const root = resolve(dir);
    const prefix = fold(root.endsWith(sep) ? root : `${root}${sep}`);
    const t = fold(target);
    if (!t.startsWith(prefix)) continue;
    const parts = target.slice(prefix.length).split(/[\\/]/);
    if (parts.length !== 2) continue;
    const name = parts[0] ?? "";
    if (!isValidSkillName(name)) continue;
    return { name };
  }
  return null;
}
