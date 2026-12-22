// Skills index for the system prompt: skills load by naming them, there is no `/name` command.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildSkillsIndex, descriptionForIndex } from "../memory/loader.js";
import { skillDirsOf, type SkillsPath } from "../skills/locate.js";

export async function loadSkillsIndex(skillsPath: SkillsPath): Promise<string> {
  try {
    const { listSkills } = await import("../skills/manage.js");
    const { skills } = await listSkills(skillsPath);
    const dirs = skillDirsOf(skillsPath);
    const items: Array<{ name: string; description: string }> = [];
    for (const f of skills) {
      if (f.state !== "active") continue;
      let content = "";
      if (!f.description) {
        for (const dir of dirs) {
          try {
            content = await readFile(join(resolve(dir), f.skill, "SKILL.md"), "utf-8");
            break;
          } catch {
            content = "";
          }
        }
      }
      items.push({ name: f.skill, description: descriptionForIndex(f.description ?? undefined, content) });
    }
    return buildSkillsIndex(items);
  } catch {
    return "";
  }
}
