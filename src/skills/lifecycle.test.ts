// The life of a skill after it exists: the passive curator marks it stale,
// archives it and brings it back; the archive is never a deletion; and the copy
// the product ships keeps its own manifest so a release refreshes what nobody
// edited, never resurrects what the user deleted, and can be reset on demand.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ARCHIVE_DIR, listArchived, restoreArchivedSkill } from "./archive.js";
import { pruneSkills } from "./curator.js";
import { readSkill, skillTool } from "./index.js";
import { productSkillsDir } from "./locate.js";
import { fingerprintSkill, readProductManifest, restoreProductSkill, syncProductSkills } from "./product.js";
import { getFrozenSystem } from "../agent/system.js";
import { allowTools, runExecute } from "../testing/toolkit.js";
import { withDir } from "../testing/tmp.js";

const skillBody = (name: string, body = "original"): string =>
  `---\nname: ${name}\ndescription: a test guide for ${name}\nversion: 1.0.0\n---\n\n## When-to-Use\nx\n\n## Procedure\nx\n\n## Pitfalls\nx\n\n## Verification\nx\n\n${body}\n`;

async function putSkill(root: string, name: string, body = "original"): Promise<void> {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "SKILL.md"), skillBody(name, body), "utf-8");
}

async function putArchived(root: string, dir: string, body = "skill body"): Promise<void> {
  await mkdir(join(root, ARCHIVE_DIR, dir), { recursive: true });
  await writeFile(join(root, ARCHIVE_DIR, dir, "SKILL.md"), body, "utf-8");
}

const bodyOf = (root: string, name: string): Promise<string> => readFile(join(root, name, "SKILL.md"), "utf-8");

describe("the curator", () => {
  it("marks an unused skill stale, archives it without deleting it, and reading brings it back", () =>
    withDir("kou-cur-", async (dir) => {
      await putSkill(dir, "old");
      await mkdir(join(dir, "noskill"), { recursive: true });
      const stale = await pruneSkills(dir, { staleAfterDays: 0, archiveAfterDays: 100, now: new Date() });
      assert.deepEqual([stale.markedStale, stale.archived], [["old"], []]);
      assert.deepEqual((await pruneSkills(dir, { staleAfterDays: 100, archiveAfterDays: 200, now: new Date() })).reactivated, ["old"]);

      const res = await pruneSkills(dir, { staleAfterDays: 0, archiveAfterDays: 0, now: new Date() });
      assert.deepEqual([res.archived, res.reviewed], [["old"], 1], "a directory without SKILL.md is not a skill");
      assert.deepEqual([existsSync(join(dir, "old")), existsSync(join(dir, "noskill")), await listArchived(dir)], [false, true, ["old"]]);
      assert.equal((await readSkill(dir, "old")).name, "old");
      assert.deepEqual([existsSync(join(dir, "old", "SKILL.md")), existsSync(join(dir, ARCHIVE_DIR, "old"))], [true, false]);
    }));

  it("leaves the product's own skills out of the profile's evolution", () =>
    withDir("kou-cur-", async (dir) => {
      const product = join(dir, "product");
      await putSkill(product, "ops", "shipped");
      await syncProductSkills([dir, product]);
      await putSkill(dir, "own", "profile skill");
      assert.deepEqual((await pruneSkills(dir, { staleAfterDays: 0, archiveAfterDays: 0, now: new Date() })).archived, ["own"]);
      assert.equal(existsSync(join(dir, "ops", "SKILL.md")), true);
    }));
});

describe("the archive", () => {
  it("restores the newest copy without overwriting a live one and drops junk names", () =>
    withDir("kou-archive-", async (dir) => {
      await putArchived(dir, "my-skill-2026-10-01T00-00-00-000Z", "older");
      await putArchived(dir, "my-skill-2026-11-01T00-00-00-000Z", "newer");
      assert.equal(await restoreArchivedSkill(dir, "my-skill"), join(dir, "my-skill", "SKILL.md"));
      assert.equal(await bodyOf(dir, "my-skill"), "newer");
      assert.deepEqual(await listArchived(dir), ["my-skill"], "the older copy is still archived");

      await putSkill(dir, "live", "live");
      await putArchived(dir, "live-2026-10-01T00-00-00-000Z", "archived");
      assert.equal(await restoreArchivedSkill(dir, "live"), join(dir, "live", "SKILL.md"));
      assert.match(await bodyOf(dir, "live"), /live/, "the archived copy did not overwrite the live one");

      await putArchived(dir, "Bad-2026-10-01T00-00-00-000Z");
      await putArchived(dir, "foo-2026-10-01T00-00-00-000Z");
      await putArchived(dir, "bar");
      await putArchived(dir, "Bad Name");
      assert.deepEqual([await restoreArchivedSkill(dir, "Bad"), await restoreArchivedSkill(dir, "missing")], [null, null]);
      assert.deepEqual([...(await listArchived(dir))].sort(), ["bar", "foo", "live", "my-skill"]);
    }));
});

describe("profile skills written through the file tools", () => {
  it("discovers a written skill on the next turn and serves its corrected description", () =>
    withDir("kou-skill-live-", async (dir) => {
      const skillsDir = join(dir, "skills");
      const path = join(skillsDir, "orders", "SKILL.md");
      const opts = { dataDir: dir, agentId: "kou", skillsDir, cwd: dir, tools: ["skill"] };
      const tools = allowTools(dir, { skillsDir });
      const content = (description: string) =>
        `---\nname: orders\ndescription: ${description}\nversion: 1.0.0\n---\n\n# Orders\n\nFollow the checklist.\n`;

      const before = await getFrozenSystem(opts);
      assert.doesNotMatch(before.system, /- orders:/);
      assert.equal((await getFrozenSystem(opts)).fromCache, true);

      await runExecute(tools["write"], { path, content: content("Check live orders.") });
      const discovered = await getFrozenSystem(opts);
      assert.equal(discovered.fromCache, false);
      assert.match(discovered.system, /- orders: Check live orders\./);
      const viewed = (await runExecute(skillTool(skillsDir), { action: "view", skill: "orders" })) as { content: string };
      assert.match(viewed.content, /Follow the checklist\./);

      await runExecute(tools["edit"], { path, oldText: "Check live orders.", newText: "Check refunds." });
      const next = await getFrozenSystem(opts);
      assert.equal(next.fromCache, false);
      assert.match(next.system, /- orders: Check refunds\./);
      assert.match(((await runExecute(skillTool(skillsDir), { action: "view", skill: "orders" })) as { content: string }).content, /Check refunds\./);
    }));
});

describe("product skills", () => {
  it("copies a new skill with its subtree, refreshes untouched copies, keeps edited ones and never resurrects deleted ones", () =>
    withDir("kou-product-", async (dir) => {
      const install = join(dir, "install");
      const product = join(dir, "product");
      await putSkill(product, "ops", "v1");
      await putSkill(product, "mine", "v1");
      await putSkill(product, "gone", "v1");
      await putSkill(product, "new-skill", "shipped");
      await mkdir(join(product, "new-skill", "references"), { recursive: true });
      await writeFile(join(product, "new-skill", "references", "deep.md"), "deep", "utf-8");
      assert.deepEqual((await syncProductSkills([install, product])).added.sort(), ["gone", "mine", "new-skill", "ops"]);
      assert.equal(await readFile(join(install, "new-skill", "references", "deep.md"), "utf-8"), "deep");
      assert.equal((await readProductManifest(install))["new-skill"], await fingerprintSkill(join(product, "new-skill")));

      await putSkill(install, "mine", "local learning");
      await putSkill(product, "ops", "v2");
      await putSkill(product, "mine", "v2");
      await rm(join(install, "gone"), { recursive: true, force: true });
      await putSkill(product, "gone", "v2");
      const res = await syncProductSkills([install, product]);
      assert.deepEqual([res.refreshed, res.edited, res.deleted, res.added], [["ops"], ["mine"], ["gone"], []]);
      assert.match(await bodyOf(install, "ops"), /v2/);
      assert.match(await bodyOf(install, "mine"), /local learning/);
      assert.deepEqual([existsSync(join(install, "gone", "SKILL.md")), !!(await readProductManifest(install))["gone"]], [false, true]);
    }));

  it("finds and seeds the bundled skills beside a compiled server run from another folder", () =>
    withDir("kou-product-layout-", async (dir) => {
      const server = join(dir, "resources", "server");
      const product = join(server, "skills");
      const cwd = join(dir, "server-state");
      await putSkill(product, "kou-ops", "shipped");
      await mkdir(join(server, "dist"), { recursive: true });
      await writeFile(join(server, "dist", "app.js"), "", "utf-8");

      const found = productSkillsDir(pathToFileURL(join(server, "dist", "app.js")).href, cwd);
      assert.equal(resolve(found), resolve(product));
      const install = join(dir, "install");
      assert.deepEqual((await syncProductSkills([install, found])).added, ["kou-ops"]);
      assert.match(await bodyOf(install, "kou-ops"), /shipped/);
    }));

  it("resets a product skill to the shipped original, through the function and the tool", () =>
    withDir("kou-product-", async (dir) => {
      const install = join(dir, "install");
      const product = join(dir, "product");
      await putSkill(product, "ops", "shipped");
      await syncProductSkills([install, product]);
      await putSkill(install, "ops", "tangled");
      assert.equal((await restoreProductSkill([install, product], "ops"))?.name, "ops");
      assert.match(await bodyOf(install, "ops"), /shipped/);
      assert.equal((await readProductManifest(install))["ops"], await fingerprintSkill(join(product, "ops")));

      await putSkill(install, "ops", "tangled again");
      assert.equal(((await runExecute(skillTool([install, product]), { action: "reset", name: "ops" })) as { reset: boolean }).reset, true);
      assert.match(await bodyOf(install, "ops"), /shipped/);
      assert.equal(await restoreProductSkill([install, product], "absent"), null);
    }));
});
