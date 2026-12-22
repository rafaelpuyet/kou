import { it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PhononProcess } from "./phonon-process.js";
import { withDir } from "../testing/tmp.js";

const script = `
const fs = require("node:fs");
const input = require("node:readline").createInterface({ input: process.stdin });
let busy = false;
input.on("line", line => {
  if (busy) process.exit(1);
  busy = true;
  const [text, output] = JSON.parse(line);
  setTimeout(() => {
    fs.writeFileSync(output, process.pid + ":" + text);
    busy = false;
    console.log("done");
  }, 25);
});
console.log("ready");
`;

it("serializes concurrent utterances in one resident process", () =>
  withDir("kou-voice-", async dir => {
    const a = join(dir, "first");
    const b = join(dir, "second");
    const worker = new PhononProcess(process.execPath, ["-e", script]);
    try {
      await Promise.all([worker.synthesize("one\nline", a), worker.synthesize("two", b)]);
      const first = await readFile(a, "utf8");
      const second = await readFile(b, "utf8");
      assert.match(first, /^\d+:one\nline$/);
      assert.equal(second, first.split(":")[0] + ":two");
    } finally {
      worker.close();
    }
    await assert.rejects(worker.synthesize("closed", a));
  }));

it("rejects startup if the voice process exits before readiness", async () => {
  const worker = new PhononProcess(process.execPath, ["-e", "process.exit(1)"]);
  await assert.rejects(worker.ready);
});

it("unblocks synthesis when a call ends", async () => {
  const worker = new PhononProcess(process.execPath, ["-e", 'console.log("ready"); process.stdin.resume()']);
  await worker.ready;
  const pending = worker.synthesize("test", "unused");
  await Promise.resolve();
  worker.close();
  worker.close();
  await assert.rejects(pending);
});
