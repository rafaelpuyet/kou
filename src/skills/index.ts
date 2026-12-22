// On-demand skills with validated frontmatter.
import { join, resolve, sep } from "node:path";
import { readFile, utimes } from "node:fs/promises";
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import type { Policy } from "../tools/policy.js";
import { gated } from "../tools/context/context-approval.js";
import { restoreArchivedSkill } from "./archive.js";
import { skillDirsOf, type SkillsPath } from "./locate.js";
import { assertSkillName, isValidSkillName } from "./name.js";
import { restoreProductSkill } from "./product.js";

export { assertSkillName } from "./name.js";

const MAX_SKILL_CHARS = 100_000;
const SKILL_VERSION_RE = /^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/;

interface SkillValidation {
  ok: boolean;
  reason: string;
  warnings: string[];
}

function skillFile(skillsDir: string, name: string, file: string): string {
  assertSkillName(name);
  const root = resolve(skillsDir);
  const abs = resolve(root, name, file);
  const base = resolve(root, name);
  if (abs !== base && !abs.startsWith(base + sep)) throw new Error(`skill path outside root: ${name}`);
  if (!abs.startsWith(root + sep) && abs !== root) throw new Error(`skill path outside root: ${name}`);
  return abs;
}

function stripLeadingTitles(content: string): string {
  const lines = content.replace(/^\uFEFF/, "").split("\n");
  let i = 0;
  while (i < lines.length && lines[i]?.trim() === "") i++;
  while (i < lines.length && /^#\s+/.test(lines[i]?.trim() ?? "")) {
    i++;
    while (i < lines.length && lines[i]?.trim() === "") i++;
  }
  return lines.slice(i).join("\n");
}

export function extractFrontmatter(normalized: string): { fields: Record<string, string>; rest: string } | null {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(normalized);
  if (!m) return null;
  const fields: Record<string, string> = {};
  for (const line of (m[1] ?? "").split("\n")) {
    const fm = /^([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/.exec(line);
    if (!fm) continue;
    const key = fm[1] ?? "";
    let value = (fm[2] ?? "").trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).trim();
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).trim();
    if (key !== "") fields[key] = value;
  }
  return { fields, rest: normalized.slice(m[0].length) };
}

export function validateSkill(content: string, expectedName?: string): SkillValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (content.length > MAX_SKILL_CHARS) {
    errors.push(`SKILL.md too large: ${content.length} > ${MAX_SKILL_CHARS}`);
  }
  if (content.trim() === "") errors.push("empty: no content");
  const normalized = stripLeadingTitles(content);
  const fm = extractFrontmatter(normalized);
  if (!fm) {
    errors.push("missing frontmatter --- with name/description");
  } else {
    const name = fm.fields["name"] ?? "";
    const description = fm.fields["description"] ?? "";
    const version = fm.fields["version"] ?? "";
    if (name === "") errors.push("missing frontmatter 'name'");
    else if (!isValidSkillName(name)) errors.push(`invalid 'name' in frontmatter: ${name}`);
    if (expectedName && name !== "" && name !== expectedName) {
      errors.push(`frontmatter name '${name}' does not match directory '${expectedName}'`);
    }
    if (description === "") errors.push("missing frontmatter 'description'");

    if (version !== "" && !SKILL_VERSION_RE.test(version)) {
      warnings.push(`frontmatter 'version' is not semver (x.y.z): ${version}`);
    }
  }
  const ok = errors.length === 0;
  const reason = ok ? "" : `invalid skill (${expectedName ?? "skill"}): ${errors.join("; ")}`;
  return { ok, reason, warnings };
}


interface ReadSkillResult {
  name: string;
  path: string;
  content: string;
  description?: string;
  version?: string;
  warnings?: string[];
}

export async function readSkill(skillsPath: SkillsPath, name: string): Promise<ReadSkillResult> {
  const dirs = skillDirsOf(skillsPath);
  let lastErr: unknown;
  for (const dir of dirs) {
    let abs = skillFile(dir, name, "SKILL.md");
    let content: string;
    try {
      content = await readFile(abs, "utf-8");
    } catch (err: unknown) {
      lastErr = err;
      // Archived skills are recoverable: asking by name brings them back.
      const restored = await restoreArchivedSkill(dir, name).catch(() => null);
      if (restored === null) continue;
      abs = restored;
      try {
        content = await readFile(abs, "utf-8");
      } catch (err2: unknown) {
        lastErr = err2;
        continue;
      }
    }
    const validation = validateSkill(content, name);
    if (!validation.ok) {
      throw new Error(validation.reason);
    }
    const normalized = stripLeadingTitles(content);
    const fm = extractFrontmatter(normalized);
    await utimes(join(dir, name), new Date(), new Date()).catch(() => undefined);
    return {
      name,
      path: abs,
      content,
      description: fm?.fields["description"],
      version: fm?.fields["version"],
      ...(validation.warnings.length > 0 ? { warnings: validation.warnings } : {}),
    };
  }
  const detail = lastErr instanceof Error ? lastErr.message : "not found";
  throw new Error(`cannot read skill '${name}' in [${dirs.join(", ")}]: ${detail}`);
}

export const SKILL_TOOL = "skill";

export function skillTool(skillsDir: SkillsPath, policy?: Policy, canReset = true): Tool {
  return tool({
    description:
      "Lists or activates a skill under skills/<name>/SKILL.md on demand." +
      (canReset ? " `reset` puts the shipped original of a product skill back over the local copy." : ""),
    inputSchema: zodSchema(
      z.object({
        action: (canReset ? z.enum(["view", "list", "reset"]) : z.enum(["view", "list"])).optional(),
        name: z.string().optional().describe("Skill name to load (matches directory name)"),
        skill: z.string().optional().describe("Skill name to load (matches directory name)"),
      }),
    ),
    execute: async (rawInput: { action?: string; name?: string; skill?: string }) => {
      const input = (rawInput ?? {}) as { action?: string; name?: string; skill?: string };
      const action = input.action ?? "view";
      const name = (input.name ?? input.skill ?? "").trim();
      const run = <T>(fn: () => Promise<T>): Promise<T> => policy === undefined
        ? fn()
        : gated(SKILL_TOOL, { dataDir: policy.dataDir, policy }, { action, ...(name !== "" ? { name } : {}) }, fn);
      if (action === "list") {
        const { listSkills } = await import("./manage.js");
        return run(() => listSkills(skillsDir));
      }
      if (name === "") {
        throw new Error("skill tool requires skill or name");
      }
      if (action === "reset") {
        if (!canReset) throw new Error("Reset is outside this skill tool's scope.");
        return run(async () => {
          const restored = await restoreProductSkill(skillsDir, name);
          if (restored === null) throw new Error(`no product skill '${name}' to reset`);
          return { name: restored.name, path: restored.path, reset: true };
        });
      }
      return run(() => readSkill(skillsDir, name));
    },
  });
}
