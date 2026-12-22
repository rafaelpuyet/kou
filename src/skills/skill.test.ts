// Creating and using a skill: the one name format, the frontmatter contract, and the
// ordered lookup that lets a profile override the shared library.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readSkill, skillTool, validateSkill } from "./index.js";
import { listSkills } from "./manage.js";
import { primarySkillDir, skillsDirsFor } from "./locate.js";
import { isValidSkillName } from "./name.js";
import { withDir } from "../testing/tmp.js";

const SKILL_BODY = (name: string, description = "a test guide", body = "Body."): string =>
  `---\nname: ${name}\ndescription: ${description}\nversion: 0.1.0\n---\n\n# ${name}\n\n` +
  `## When-to-Use\nWhen the user asks for it with clear context.\n\n## Procedure\n1. Read the request.\n\n` +
  `## Pitfalls\nDo not invent data.\n\n## Verification\nRe-read the result.\n\n${body}\n`;

async function writeSkill(root: string, name: string, content = SKILL_BODY(name)): Promise<void> {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "SKILL.md"), content, "utf-8");
}

async function runExecute(t: unknown, args: unknown): Promise<unknown> {
  const exec = (t as { execute?: (a: unknown) => Promise<unknown> }).execute;
  if (typeof exec !== "function") throw new Error("tool without execute");
  return exec(args);
}

describe("skill names and content", () => {
  it("accepts lowercase names of two to sixty-one characters and refuses everything else", () => {
    for (const name of ["ab", "my-skill", "skill_name", "a".repeat(61)]) assert.equal(isValidSkillName(name), true, name);
    for (const name of ["", "a", "My-Skill", "my skill", "-skill", "a".repeat(62)]) assert.equal(isValidSkillName(name), false, JSON.stringify(name));
  });

  it("accepts a complete skill and refuses a malformed one naming the defect", () => {
    const valid = validateSkill(SKILL_BODY("my-skill"), "my-skill");
    assert.deepEqual([valid.ok, valid.reason], [true, ""]);
    const withoutFrontmatter = validateSkill("## When-to-Use\na\n\n## Procedure\nb\n");
    assert.equal(withoutFrontmatter.ok, false);
    assert.match(withoutFrontmatter.reason, /frontmatter/);
  });

  it("accepts a skill written in the shipped format, without the four old sections", () => {
    const minimal =
      `---\nname: minimal\ndescription: "what it does. Use for: x. Not for: y."\n---\n\n# Minimal\n\n` +
      `## When it applies\nWhen the person asks.\n\n## How it works\nRead [[index]] first.\n\n` +
      `## Limits\n- never guess.\n\n## Cases\nSituations live in [[index]].\n`;
    const validation = validateSkill(minimal, "minimal");
    assert.deepEqual([validation.ok, validation.warnings], [true, []]);
  });
});

describe("using a skill", () => {
  it("reads a valid skill, rejects an invalid one, views by name and lists active and archived status", () =>
    withDir("kou-skills-", async (dir) => {
      await writeSkill(dir, "active");
      await mkdir(join(dir, ".archive", "saved"), { recursive: true });
      await writeFile(join(dir, ".archive", "saved", "SKILL.md"), SKILL_BODY("saved"), "utf-8");
      assert.equal((await readSkill(dir, "active")).name, "active");
      await writeSkill(dir, "bad", "# no frontmatter\n\nnothing\n");
      await assert.rejects(readSkill(dir, "bad"), /invalid skill \(bad\): .+/);
      assert.equal(((await runExecute(skillTool(dir), { action: "view", skill: "active" })) as { name: string }).name, "active");
      await assert.rejects(runExecute(skillTool(dir), { action: "view" }), /requires skill/);
      const { skills } = await listSkills(dir);
      const byName = new Map(skills.map((card) => [card.skill, card.state]));
      assert.deepEqual([byName.get("active"), byName.get("saved")], ["active", "archived"]);
    }));
});

describe("where skills live", () => {
  it("keeps the profile dir before the shared one, and the profile copy wins", () =>
    withDir("kou-skillloc-", async (dir) => {
      const profileSkills = join(dir, "profiles", "work", "skills");
      const sharedDir = join(dir, "shared");
      assert.deepEqual(skillsDirsFor(join(dir, "profiles", "work"), sharedDir), [profileSkills, sharedDir]);
      assert.equal(primarySkillDir([profileSkills, sharedDir]), profileSkills);
      await writeSkill(profileSkills, "foo", SKILL_BODY("foo", "test guide", "PROFILE"));
      await writeSkill(sharedDir, "foo", SKILL_BODY("foo", "test guide", "SHARED"));
      assert.match((await readSkill([profileSkills, sharedDir], "foo")).content, /PROFILE/);
      await writeSkill(sharedDir, "kou-ops");
      assert.equal((await readSkill([profileSkills, sharedDir], "kou-ops")).name, "kou-ops");
      assert.deepEqual((await listSkills([profileSkills, sharedDir])).skills.map((card) => card.skill).sort(), ["foo", "kou-ops"]);
    }));
});
