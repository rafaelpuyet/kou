// Dictation routes: device auth, body validation and the wired handler contract.
import assert from "node:assert/strict";
import { it } from "node:test";
import { PushChannel } from "./channel.js";
import { withDir } from "../../testing/toolkit.js";

async function post(base: string, path: string, body: unknown, token = ""): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      ...(token === "" ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function pair(channel: PushChannel, base: string): Promise<string> {
  const response = await post(base, "/pair", { code: channel.store.newPairCode(), name: "Test phone" });
  return ((await response.json()) as { token: string }).token;
}

it("requires device auth and returns 404 when no dictation handler is wired", () =>
  withDir("kou-dictation-route-", async (dir) => {
    const channel = new PushChannel({ port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const routes: Array<[string, unknown]> = [
        ["/dictation/insert", { audioBase64: "AQ==" }],
        ["/dictation/prepare", {}],
        ["/dictation/release", {}],
        ["/dictation/transcribe", { audioBase64: "AQ==" }],
        ["/dictation/type", { text: "hola" }],
        ["/dictation/foreground", {}],
        ["/dictation/focus", { window: 1 }],
      ];
      for (const [path, body] of routes) {
        assert.equal((await post(base, path, body)).status, 401, path);
      }
      const token = await pair(channel, base);
      for (const [path, body] of routes) {
        assert.equal((await post(base, path, body, token)).status, 404, path);
      }
    } finally {
      channel.stop();
    }
  }));

it("transcribes live chunks, types the finished text and reports handler errors", () =>
  withDir("kou-dictation-route-", async (dir) => {
    const transcriptions: Array<{ bytes: number[]; filename: string }> = [];
    const typed: Array<{ text: string; continuation?: boolean }> = [];
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      printPairing: false,
      dictation: {
        transcribe: async (audio, filename) => {
          transcriptions.push({ bytes: [...audio], filename });
          if (filename === "silence.wav") return { ok: false, error: "no speech was recognized" };
          return { ok: true, text: "hola" };
        },
        type: async (text, options) => {
          typed.push({ text, ...(options?.continuation ? { continuation: true } : {}) });
          if (text === "fail") return { ok: false, error: "desktop input is not available" };
          return { ok: true, text };
        },
      },
    });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const token = await pair(channel, base);
      const missingAudio = await post(base, "/dictation/transcribe", { filename: "a.wav" }, token);
      assert.equal(missingAudio.status, 400);
      const emptyAudio = await post(base, "/dictation/transcribe", { audioBase64: "====" }, token);
      assert.equal(emptyAudio.status, 400);
      const arrayBody = await post(base, "/dictation/transcribe", [1, 2], token);
      assert.equal(arrayBody.status, 400);
      const invalidJson = await fetch(`${base}/dictation/transcribe`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{not json",
      });
      assert.equal(invalidJson.status, 400);

      const ok = await post(base, "/dictation/transcribe", { audioBase64: Buffer.from([1, 2]).toString("base64"), filename: "live.wav" }, token);
      assert.deepEqual(await ok.json(), { ok: true, text: "hola" });
      const silence = await post(base, "/dictation/transcribe", { audioBase64: Buffer.from([3]).toString("base64"), filename: "silence.wav" }, token);
      assert.deepEqual(await silence.json(), { ok: false, error: "no speech was recognized" });

      assert.equal((await post(base, "/dictation/type", { text: "  " }, token)).status, 400);
      assert.equal((await post(base, "/dictation/type", [1], token)).status, 400);
      const typedOk = await post(base, "/dictation/type", { text: "hola mundo" }, token);
      assert.deepEqual(await typedOk.json(), { ok: true, text: "hola mundo" });
      const typedFail = await post(base, "/dictation/type", { text: "fail" }, token);
      assert.deepEqual(await typedFail.json(), { ok: false, error: "desktop input is not available" });

      assert.deepEqual(transcriptions, [
        { bytes: [1, 2], filename: "live.wav" },
        { bytes: [3], filename: "silence.wav" },
      ]);
      assert.deepEqual(typed, [{ text: "hola mundo" }, { text: "fail" }]);
    } finally {
      channel.stop();
    }
  }));

it("captures and restores the foreground window and forwards it when typing", () =>
  withDir("kou-dictation-route-", async (dir) => {
    const typed: Array<{ text: string; window?: number }> = [];
    const focused: number[] = [];
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      printPairing: false,
      dictation: {
        foreground: () => 4242,
        focus: (window) => {
          focused.push(window);
          return window === 4242;
        },
        type: async (text, options) => {
          typed.push({ text, ...(options?.window !== undefined ? { window: options.window } : {}) });
          return { ok: true, text };
        },
      },
    });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const token = await pair(channel, base);
      const foreground = await post(base, "/dictation/foreground", {}, token);
      assert.deepEqual(await foreground.json(), { ok: true, window: 4242 });
      assert.deepEqual(await (await post(base, "/dictation/focus", { window: 4242 }, token)).json(), { ok: true });
      assert.deepEqual(await (await post(base, "/dictation/focus", { window: 1 }, token)).json(), {
        ok: false,
        error: "could not focus the target window",
      });
      assert.equal((await post(base, "/dictation/focus", { window: "x" }, token)).status, 400);
      const typedWithWindow = await post(base, "/dictation/type", { text: "hola", window: 4242 }, token);
      assert.deepEqual(await typedWithWindow.json(), { ok: true, text: "hola" });
      assert.equal((await post(base, "/dictation/type", { text: "hola", window: 0 }, token)).status, 400);
      assert.deepEqual(focused, [4242, 1]);
      assert.deepEqual(typed, [{ text: "hola", window: 4242 }]);
    } finally {
      channel.stop();
    }
  }));

it("preloads and releases the local STT model around dictation", () =>
  withDir("kou-dictation-route-", async (dir) => {
    let prepared = 0;
    let released = 0;
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      printPairing: false,
      dictation: {
        prepare: () => {
          prepared += 1;
        },
        release: () => {
          released += 1;
        },
        insert: async () => ({ ok: true, text: "hola" }),
      },
    });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const token = await pair(channel, base);
      const response = await post(base, "/dictation/prepare", {}, token);
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(prepared, 1);
      const release = await post(base, "/dictation/release", {}, token);
      assert.deepEqual(await release.json(), { ok: true });
      assert.equal(released, 1);
    } finally {
      channel.stop();
    }
  }));

it("validates the insert body, forwards audio and accepts long recordings", () =>
  withDir("kou-dictation-route-", async (dir) => {
    const calls: Array<{ bytes: number[]; filename: string; continuation?: boolean }> = [];
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      printPairing: false,
      dictation: {
        insert: async (audio, filename, options) => {
          calls.push({ bytes: [...audio], filename, ...(options?.continuation ? { continuation: true } : {}) });
          if (filename === "fail.wav") return { ok: false, error: "no speech was recognized" };
          return { ok: true, text: "hola mundo" };
        },
      },
    });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const token = await pair(channel, base);
      const invalidJson = await fetch(`${base}/dictation/insert`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{not json",
      });
      assert.equal(invalidJson.status, 400);
      assert.equal((await post(base, "/dictation/insert", [1, 2], token)).status, 400);
      assert.equal((await post(base, "/dictation/insert", { filename: "a.wav" }, token)).status, 400);
      assert.equal((await post(base, "/dictation/insert", { audioBase64: "====" }, token)).status, 400);

      const ok = await post(base, "/dictation/insert", { audioBase64: Buffer.from([1, 2, 3]).toString("base64"), filename: "sample.wav" }, token);
      assert.deepEqual(await ok.json(), { ok: true, text: "hola mundo" });
      const fallbackName = await post(base, "/dictation/insert", { audioBase64: Buffer.from([4, 5]).toString("base64") }, token);
      assert.equal(fallbackName.status, 200);
      const failed = await post(base, "/dictation/insert", { audioBase64: Buffer.from([9]).toString("base64"), filename: "fail.wav" }, token);
      assert.deepEqual(await failed.json(), { ok: false, error: "no speech was recognized" });
      const continued = await post(base, "/dictation/insert", { audioBase64: Buffer.from([7]).toString("base64"), continuation: true }, token);
      assert.equal(continued.status, 200);

      const long = Buffer.alloc(44 + 30 * 32_000, 7);
      const longRes = await post(base, "/dictation/insert", { audioBase64: long.toString("base64"), filename: "dictation.wav" }, token);
      assert.equal(longRes.status, 200);

      assert.deepEqual(calls.slice(0, 4), [
        { bytes: [1, 2, 3], filename: "sample.wav" },
        { bytes: [4, 5], filename: "dictation.wav" },
        { bytes: [9], filename: "fail.wav" },
        { bytes: [7], filename: "dictation.wav", continuation: true },
      ]);
      assert.equal(calls[4]?.bytes.length, long.byteLength);
    } finally {
      channel.stop();
    }
  }));
