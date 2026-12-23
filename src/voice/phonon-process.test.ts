import { it } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PhononProcess } from "./phonon-process.js";
import { ResidentPhonon } from "./phonon-resident.js";
import type { PhononRequest } from "./phonon-runtime.js";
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

it("keeps the call voice after a crash, a voice change or another call hanging up", () =>
  withDir("kou-resident-", async dir => {
    const flaky = script.replace("busy = true;", 'busy = true;\n  if (JSON.parse(line)[0] === "crash" && !fs.existsSync("crashed")) { fs.writeFileSync("crashed", ""); process.exit(1); }\n  if (JSON.parse(line)[0] === "poison") process.exit(1);')
      .replaceAll('"crashed"', JSON.stringify(join(dir, "crashed")));
    let starts = 0;
    const alone: string[] = [];
    const resident = new ResidentPhonon({
      install: async () => "",
      single: async ({ text, output }) => { alone.push(text); await writeFile(output, "alone"); return { voice: "" }; },
      start: () => { starts += 1; return new PhononProcess(process.execPath, ["-e", flaky]); },
    });
    const say = async (text: string, over: Partial<PhononRequest> = {}): Promise<string> => {
      const output = join(dir, `${text}.wav`);
      await resident.run({ dataDir: dir, text, language: "es", voice: "", speed: 1, output, ...over });
      return readFile(output, "utf8");
    };
    const first = resident.hold();
    const second = resident.hold();
    try {
      const pid = (spoken: string): string | undefined => spoken.split(":")[0];
      const before = await say("one");
      assert.match(await say("crash"), /:crash$/, "the sentence that met the crash is still spoken");
      assert.equal(await say("poison"), "alone");
      const after = await say("two");
      assert.match(after, /:two$/, "one impossible sentence does not end the shared voice");
      assert.notEqual(pid(after), pid(before));
      const running = starts;
      first();
      assert.equal(pid(await say("three")), pid(after), "the call that hung up earlier leaves this one alone");
      assert.equal(starts, running);
      assert.deepEqual(await Promise.all([say("four"), say("five", { speed: 2 })]).then((all) => all.map((s) => s.split(":")[1])), ["four", "five"]);
      await resident.runAside({ dataDir: dir, text: "file", language: "es", voice: "", speed: 1, output: join(dir, "file") });
      assert.deepEqual(alone, ["poison", "file"], "a recording never makes the call wait");
    } finally {
      first();
      second();
    }
  }));
