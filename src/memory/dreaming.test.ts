import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withDir } from "../testing/tmp.js";
import { closeDreamingRun, compactDreamingIndex, dreamingDate, ensureDreamingRun, pruneDreamingDrafts } from "./dreaming.js";

describe("dreaming's night record", () => {
  it("opens one log per night, closes a documented retry once and keeps a missing review unfinished", () =>
    withDir("kou-dreaming-record-", async (dataDir) => {
      assert.equal(dreamingDate(new Date(2026, 11, 11)), "11-12-2026");
      await ensureDreamingRun(dataDir, "11-12-2026", new Date(2026, 11, 11, 4, 0));
      await ensureDreamingRun(dataDir, "11-12-2026", new Date(2026, 11, 11, 4, 1));
      assert.equal(await readFile(join(dataDir, "dreaming", "index.md"), "utf-8"), "# Dreaming index\n");
      const logPath = join(dataDir, "dreaming", "11-12-2026", "log.md");
      assert.equal(await readFile(logPath, "utf-8"), "# 11-12-2026 — started 04:00\n");
      await closeDreamingRun(dataDir, "11-12-2026", "ok", new Date(2026, 11, 11, 4, 5));
      await ensureDreamingRun(dataDir, "11-12-2026", new Date(2026, 11, 11, 4, 10));
      await writeFile(logPath, "Checked the schedule.\n", { flag: "a" });
      await closeDreamingRun(dataDir, "11-12-2026", "ok", new Date(2026, 11, 11, 5, 0));
      await closeDreamingRun(dataDir, "11-12-2026", "ok", new Date(2026, 11, 11, 5, 1));
      assert.match(await readFile(logPath, "utf-8"), /unfinished missing review notes[\s\S]+restarted 04:10\nChecked the schedule\.\n\n## closed 05:00\n$/);
    }));

  it("prunes the drafts past the window and leaves the log, the index and the rest alone", () =>
    withDir("kou-dreaming-prune-", async (dataDir) => {
      const root = join(dataDir, "dreaming");
      for (const name of ["20-10-2026", "13-10-2026", "12-10-2026", "11-10-2026", "2026-10-10", "notas"]) {
        await mkdir(join(root, name), { recursive: true });
      }
      await writeFile(join(root, "11-10-2026", "log.md"), "# 11-10-2026\nverified\n");
      await writeFile(join(root, "11-10-2026", "proposal-prices.md"), "draft\n");
      await writeFile(join(root, "index.md"), "# Dreaming index\n11-10-2026 | 04:00 | prices | proposed | 11-10-2026/proposal-prices.md\n");
      const removed = await pruneDreamingDrafts(dataDir, undefined, 7, new Date(2026, 9, 20, 4, 0));
      assert.deepEqual(removed.sort(), ["11-10-2026", "12-10-2026", "13-10-2026"], "the seventh day goes");
      assert.deepEqual((await readdir(root)).sort(), ["11-10-2026", "20-10-2026", "2026-10-10", "index.md", "notas"], "today, the kept log, the index and legacy folders stay");
      assert.match(await readFile(join(root, "11-10-2026", "log.md"), "utf-8"), /verified/);
      await assert.rejects(readFile(join(root, "11-10-2026", "proposal-prices.md"), "utf-8"));
      assert.match(await readFile(join(root, "index.md"), "utf-8"), /prices/);
      const unrelated = join(dataDir, "other-work");
      await mkdir(join(unrelated, "12-10-2026"), { recursive: true });
      await rename(root, join(dataDir, "original-drafts"));
      await symlink(unrelated, root, "junction");
      await assert.rejects(pruneDreamingDrafts(dataDir, undefined, 7, new Date(2026, 9, 20, 4, 0)), /root folder was redirected/);
      assert.deepEqual(await readdir(unrelated), ["12-10-2026"]);
    }));

  it("keeps the latest state per subject when the index compacts", () =>
    withDir("kou-dreaming-index-", async (dataDir) => {
      await ensureDreamingRun(dataDir, "11-12-2026", new Date(2026, 11, 11, 4, 0));
      const index = join(dataDir, "dreaming", "index.md");
      await writeFile(index, [
        "# Dreaming index",
        "10-12-2026 | 04:00 | prices | proposed | 10-12-2026/proposal-prices.md",
        "11-12-2026 | 04:00 | prices | applied | prices.md",
        "11-12-2026 | 04:00 | classes | idea | 11-12-2026/log.md",
      ].join("\n") + "\n");
      await compactDreamingIndex(dataDir, undefined, new Date(2026, 11, 11));
      const text = await readFile(index, "utf-8");
      assert.doesNotMatch(text, /proposed \| 10-12-2026/);
      assert.match(text, /prices \| applied/);
      assert.match(text, /classes \| idea/);
    }));
});
