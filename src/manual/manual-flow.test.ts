// The manual's life: writing documents, reading one with everything it requires, and the refusals
// that keep the tree whole when a model saves what it read or drops what it depends on.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runExecute, ungatedTools, withDir } from "../testing/toolkit.js";

const POLICY = {
  id: "P-PRICE", route: "money > prices", kind: "info" as const,
  body: "A class is refunded at the price per class, minus one class.",
};

const SITUATION = {
  id: "S-REFUND", route: "money > refunds", kind: "situation" as const,
  covers: "the member leaves the plan and asks for the unused classes back",
  doesNotCover: "a payment that does not appear in the system: that is S-PAYMENT",
  requires: ["P-PRICE"],
  body: "1. Confirm the member is leaving.\n2. Count the unused classes and refund at the price per class.",
};

describe("manual", () => {
  it("lists the tree by card, searches it, and reads the closure and the stored text", () =>
    withDir("kou-manual-", async (dir) => {
      const tools = ungatedTools(dir);
      await runExecute(tools["manual_write"], POLICY);
      await runExecute(tools["manual_write"], SITUATION);

      const root = (await runExecute(tools["manual_list"], {})) as { folders: Array<{ path: string }> };
      const folder = (await runExecute(tools["manual_list"], { path: "money" })) as { documents: Array<{ id: string; covers: string }> };
      assert.deepEqual([root.folders.map((f) => f.path), folder.documents.map((d) => d.id)], [["money"], ["P-PRICE", "S-REFUND"]]);
      assert.match(folder.documents[1]!.covers, /unused classes back/);

      const found = await runExecute(tools["manual_search"], {
        semantic: ["unused classes"], keyword: ["money>refunds", "unused classes"],
      }) as { results: Array<{ id: string; covers: string; doesNotCover: string }> };
      const [candidate] = found.results;
      assert.equal(candidate?.id, "S-REFUND");
      assert.match(candidate!.doesNotCover, /S-PAYMENT/);
      assert.equal(found.results.filter((result) => result.id === candidate?.id).length, 1);
      const excluded = await runExecute(tools["manual_search"], { keyword: ["S-PAYMENT"] }) as typeof found;
      assert.deepEqual(excluded.results, [], "an excluded topic does not rank as covered");
      const pattern = await runExecute(tools["manual_search"], { regex: "MINUS\\s+one" }) as typeof found;
      assert.deepEqual(pattern.results.map((r) => r.id), ["P-PRICE"]);
      const strict = await runExecute(tools["manual_search"], { regex: "MINUS\\s+one", ignoreCase: false }) as typeof found;
      assert.deepEqual(strict.results, []);
      const withMeaning = ungatedTools(dir, { memoryEmbedder: {
        name: "manual-test", identity: "manual-test", dim: () => 2,
        embed: async (texts) => texts.map((text) => Float32Array.from(/terminate membership|S-REFUND/.test(text) ? [1, 0] : [0, 1])),
      } });
      const byMeaning = await runExecute(withMeaning["manual_search"], { semantic: ["terminate membership"], topK: 1 }) as typeof found;
      assert.equal(byMeaning.results[0]?.id, "S-REFUND");

      const read = (await runExecute(tools["manual_read"], { id: candidate!.id })) as { complete: boolean; documents: string[]; text: string };
      assert.deepEqual([read.complete, read.documents], [true, ["S-REFUND", "P-PRICE"]]);
      assert.match(read.text, /minus one class/);
      const file = join(dir, "manual", "docs", "s-refund.md");
      await writeFile(file, (await readFile(file, "utf8")).replaceAll("\n", "\r\n"));
      const raw = (await runExecute(tools["manual_read"], { id: "S-REFUND", raw: true })) as { version: number; body: string };
      assert.deepEqual([raw.version, /Count the unused classes/.test(raw.body)], [1, true]);
    }));

  it("refuses to save resolved text, a dropped requirement, a stale version, a cycle or an incomplete card", () =>
    withDir("kou-manual-", async (dir) => {
      const tools = ungatedTools(dir);
      await runExecute(tools["manual_write"], POLICY);
      await runExecute(tools["manual_write"], SITUATION);
      const read = (await runExecute(tools["manual_read"], { id: "S-REFUND" })) as { text: string };

      await assert.rejects(runExecute(tools["manual_write"], { ...SITUATION, body: read.text, version: 1 }), /refused: .*expanded text/);
      await assert.rejects(runExecute(tools["manual_write"], { ...SITUATION, requires: [], version: 1 }), /refused: .*drops requirements: P-PRICE/);
      await assert.rejects(runExecute(tools["manual_write"], { ...SITUATION, version: 7 }), /refused: .*stale version/);
      await assert.rejects(runExecute(tools["manual_write"], { ...SITUATION, id: SITUATION.id.toLowerCase() }), /document ID conflicts with S-REFUND/);
      await assert.rejects(runExecute(tools["manual_write"], {
        id: "P-PRICE", route: "money > prices", body: "now it needs the other one", requires: ["S-REFUND"], version: 1,
      }), /refused: .*cycle/);
      await assert.rejects(runExecute(tools["manual_write"], { id: "S-BARE", route: "money > bare", kind: "situation", body: "no card" }), /needs covers/);
    }));

  it("refuses to delete a required document, moves it safely, and deletes only after allowing the drop", () =>
    withDir("kou-manual-", async (dir) => {
      const tools = ungatedTools(dir);
      await runExecute(tools["manual_write"], POLICY);
      await runExecute(tools["manual_write"], SITUATION);
      await assert.rejects(runExecute(tools["manual_delete"], { id: "P-PRICE" }), /refused: S-REFUND still require P-PRICE/);
      await runExecute(tools["manual_move"], { id: "P-PRICE", route: "money > policies > prices" });
      const read = (await runExecute(tools["manual_read"], { id: "S-REFUND" })) as { complete: boolean; text: string };
      assert.deepEqual([read.complete, /minus one class/.test(read.text)], [true, true]);
      await runExecute(tools["manual_write"], { ...SITUATION, requires: [], version: 1, allowDrop: ["P-PRICE"] });
      await runExecute(tools["manual_delete"], { id: "P-PRICE" });
      await assert.rejects(runExecute(tools["manual_read"], { id: "P-PRICE" }), /no document P-PRICE/);
    }));
});
