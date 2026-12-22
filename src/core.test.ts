// Small shared foundations: log redaction, temporal brackets, atomic state
// replacement and the in-process model cache.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic, writeFileAtomicSync, withPathLock } from "./atomic.js";
// @ts-expect-error: ".ts" for node --test; tsc NodeNext requires ".js"
import { redact } from "./logger.ts";
import { isModelCached, modelNotice, onnxFileComplete, purgeCorruptModelCache } from "./local-runtime/model.js";
import { ModelSlot } from "./local-runtime/model-ttl.js";
import { lastNoticeAt, recordNotice, recordTurn } from "./session/store.js";
import { lastContactAt, lastSentAt, openingWhen, transcriptWhen } from "./temporal.js";
import { withDir } from "./testing/tmp.js";

describe("log redaction and temporal brackets", () => {
  it("redacts credentials without touching ordinary text", () => {
    for (const [line, expected] of [
      ["key sk-abcdefghijklmnop1234567890 done", "key [REDACTED] done"],
      ["auth Bearer abcdefghijklmnopqrstuvwx", "auth [REDACTED]"],
      ["bot 123456789:AAESUlQF1iT9xmCTIJH5RVYv6Wr2uKjyQAw", "bot [REDACTED]"],
      ["model gemini-3.8-flash ready", "model gemini-3.8-flash ready"],
    ] as Array<[string, string]>) assert.equal(redact(line), expected, line);
  });
  it("finds the last real send, formats the gap and lets a delivered notice win", () =>
    withDir("kou-temporal-", async (dataDir) => {
      assert.equal(lastSentAt([
        { role: "user", content: "hi", at: "2026-10-07T07:00:00.000Z" },
        { role: "assistant", content: "hey", at: "2026-10-07T07:00:05.000Z" },
        { role: "assistant", content: "[SILENT]", at: "2026-10-07T08:00:00.000Z" },
      ]), "2026-10-07T07:00:05.000Z");
      assert.match(openingWhen("2026-10-06T23:30:00.000Z", new Date("2026-10-07T09:14:00.000Z")), /9h 44m since the last message with the user$/);
      await recordNotice(dataDir, "kou", "\u26A0\uFE0F a message could not be delivered");
      assert.match(await transcriptWhen(dataDir, "kou", new Date(Date.now() + 10 * 60_000)), /10m since the last message with the user$/);
      await recordTurn(dataDir, "kou", [{ role: "assistant", content: "hola", at: "2020-01-01T00:00:00.000Z" }]);
      assert.equal(await lastContactAt(dataDir, "kou"), await lastNoticeAt(dataDir, "kou"));
    }));
});

describe("atomic write", () => {
  const leftovers = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
  it("replaces atomically, serializes racers and locks, and survives failed writes", () =>
    withDir("kou-atomic-", async (dir) => {
      const path = join(dir, "state.json");
      await Promise.all(Array.from({ length: 12 }, (_, i) => writeFileAtomic(path, `payload-${i}`)));
      assert.match(await readFile(path, "utf-8"), /^payload-\d+$/);
      await mkdir(join(dir, "target"));
      await assert.rejects(writeFileAtomic(join(dir, "target"), "x"));
      writeFileAtomicSync(join(dir, "sync.json"), "sync");
      assert.equal(await readFile(join(dir, "sync.json"), "utf-8"), "sync");
      assert.deepEqual(await leftovers(dir), []);
      await writeFileAtomic(path, JSON.stringify({ n: 0 }));
      const bump = () => withPathLock(path, async () => {
        const n = (JSON.parse(await readFile(path, "utf-8")) as { n: number }).n;
        await writeFileAtomic(path, JSON.stringify({ n: n + 1 }));
      });
      await Promise.all([bump(), bump()]);
      assert.deepEqual(JSON.parse(await readFile(path, "utf-8")), { n: 2 });
      let active = 0;
      let maxActive = 0;
      const cycle = (name: string, platform: string) =>
        withPathLock(join(dir, name), async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 20));
          active -= 1;
        }, platform);
      await Promise.all([cycle("USER.md", "win32"), cycle("user.md", "win32")]);
      assert.equal(maxActive, 1, "the same file under two spellings must not run twice at once");
      maxActive = 0;
      await Promise.all([cycle("A.md", "linux"), cycle("a.md", "linux")]);
      assert.equal(maxActive, 2, "case-distinct paths stay independent where the filesystem does");
      await assert.rejects(withPathLock(join(dir, "queue.json"), async () => { throw new Error("boom"); }));
      let ran = false;
      await withPathLock(join(dir, "queue.json"), () => { ran = true; });
      assert.equal(ran, true, "a failed cycle must not poison the queue");
    }));
});

describe("local models", () => {
  it("announces a download exactly once, aggregates progress and reports loaded models", () => {
    const lines: string[] = [];
    const original = console.info;
    console.info = (line: string) => lines.push(line);
    try {
      modelNotice("Xenova/x", 30, true).progress_callback({ status: "progress", file: "model.onnx", total: 1 });
      assert.match(lines.at(-1) ?? "", /loaded local model Xenova\/x/);
      const progress: number[] = [];
      const download = modelNotice("Xenova/y", 30, false, (value) => progress.push(value));
      download.progress_callback({ status: "initiate", file: "config.json" });
      download.progress_callback({ status: "progress", file: "tokenizer.json", total: 1 });
      assert.equal(lines.length, 1, "no line before a weights file is seen");
      download.progress_callback({ status: "progress", file: "onnx/model.onnx", loaded: 45, total: 90 });
      download.progress_callback({ status: "progress", file: "onnx/model.onnx", loaded: 45, total: 90 });
      assert.equal(lines.length, 2, "announced exactly once");
      assert.match(lines.at(-1) ?? "", /downloading model Xenova\/y \(~30MB/);
      assert.ok(progress.length > 0 && progress.at(-1)! > progress[0]!, "progress grows as files download");
      modelNotice("Xenova/w", 0, false).progress_callback({ status: "download", file: "model.onnx" });
      assert.equal(lines.length, 2, "no size to report = no line");
      assert.equal(isModelCached("/does/not/exist", "a/b"), false);
    } finally {
      console.info = original;
    }
  });
  it("shares one load that outlasts the idle time", async () => {
    const slot = new ModelSlot<object>("slow", 5);
    let loads = 0;
    const load = async () => { loads += 1; await new Promise((resolve) => setTimeout(resolve, 40)); return {}; };
    const first = slot.get(load);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await Promise.all([first, slot.get(load)]);
    assert.equal(loads, 1);
    slot.evict();
  });
  it("drops a cached model when a weights or json file is truncated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-cache-"));
    try {
      // ModelProto: ir_version=7 (field 1 varint) + graph (field 7, length 5).
      const validOnnx = Buffer.from([0x08, 0x07, 0x3a, 0x05, 1, 2, 3, 4, 5]);
      const modelDir = join(dir, "Xenova", "whisper-base");
      mkdirSync(join(modelDir, "onnx"), { recursive: true });
      const onnxPath = join(modelDir, "onnx", "encoder_model_quantized.onnx");
      writeFileSync(onnxPath, validOnnx);
      writeFileSync(join(modelDir, "config.json"), '{"model_type":"whisper"}');
      assert.equal(await purgeCorruptModelCache(dir, "Xenova/whisper-base"), false);
      assert.ok(existsSync(modelDir), "valid cache is kept");
      assert.equal(isModelCached(dir, "Xenova/whisper-base"), true);
      writeFileSync(onnxPath, validOnnx.subarray(0, validOnnx.length - 1));
      assert.equal(onnxFileComplete(onnxPath), false);
      assert.equal(isModelCached(dir, "Xenova/whisper-base"), false, "an interrupted download is not ready");
      assert.equal(await purgeCorruptModelCache(dir, "Xenova/whisper-base"), true);
      assert.equal(existsSync(modelDir), false, "truncated model is purged");
      mkdirSync(join(modelDir, "onnx"), { recursive: true });
      writeFileSync(onnxPath, validOnnx);
      writeFileSync(join(modelDir, "tokenizer.json"), "{not json");
      assert.equal(await purgeCorruptModelCache(dir, "Xenova/whisper-base"), true);
      assert.equal(existsSync(modelDir), false, "broken json purges the model");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
