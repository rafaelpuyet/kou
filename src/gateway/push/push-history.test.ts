import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withDir } from "../../testing/toolkit.js";
import { DeviceStore } from "./devices.js";
import { EventQueue } from "./queue.js";
import { PushChannel } from "./channel.js";
import { createChannels } from "../index.js";
import { recordTurn } from "../../session/store.js";
import { createSession, deleteSession, resolveSessionId } from "../../session/sessions.js";
import { activeRuns, activeSubagents } from "../../subagents/delegate-state.js";
import { toTranscriptMessage } from "../../llm/messages.js";
import { auth, post, rig, type Rig } from "../push-test-helpers.js";

it("keeps what the agent sent behind a cursor, so a lost knock costs nothing", async () => {
  await withDir("kou-push-queue-", async (dir) => {
    const r = await rig(dir);
    await r.channel.send({ user: "owner", channel: "push", text: "terminó el parte del día" });

    const first = (await (await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })).json()) as {
      cursor: number;
      events: Array<{ kind: string; text?: string }>;
    };
    assert.deepEqual(
      [first.events.length, first.events[0]?.kind, first.events[0]?.text],
      [1, "message", "terminó el parte del día"],
      "the message is there, with its text",
    );

    const again = (await (await fetch(`${r.base}/pending?since=${first.cursor}`, { headers: auth(r.token) })).json()) as {
      events: unknown[];
    };
    assert.equal(again.events.length, 0, "asking from the cursor does not repeat it");
    r.close();
  });
});
it("resets a phone with an old cursor after rebuilding the queue", () =>
  withDir("kou-push-rebuilt-", async (dir) => {
    const original = await rig(dir);
    const headers = auth(original.token);
    const read = async (r: Rig, path: string): Promise<unknown> => {
      const response = await fetch(`${r.base}${path}`, { headers, signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const history = async (r: Rig) => await read(r, "/history") as {
      cursor: number; epoch: string; messages: Array<{ id: number; text: string }>;
    };
    let old: Awaited<ReturnType<typeof history>>;
    try {
      for (const text of ["one", "two"]) await original.channel.send({ user: "owner", channel: "push", text });
      old = await history(original);
    } finally {
      original.close();
    }
    assert.equal(old.cursor, 2);

    writeFileSync(join(dir, "queue.sqlite"), "");
    const rebuilt = await rig(dir);
    try {
      const empty = await history(rebuilt);
      assert.notEqual(empty.epoch, old.epoch);
      rebuilt.channel.events.seed([{ kind: "message", text: "restored" }]);

      const restored = await history(rebuilt);
      assert.notEqual(restored.epoch, empty.epoch);
      assert.equal(restored.cursor, 1);
      const reset = { cursor: restored.cursor, epoch: restored.epoch, events: [], reset: true };
      assert.deepEqual(await read(rebuilt, `/pending?since=${old.cursor}&epoch=${old.epoch}&wait=30000`), reset);
      assert.deepEqual(await read(rebuilt, "/pending?since=0&epoch=&wait=30000"), reset);
      const after = await history(rebuilt);
      assert.deepEqual(after.messages.map(({ id, text }) => [id, text]), [[1, "restored"]]);
      assert.equal(after.epoch, restored.epoch);
    } finally {
      rebuilt.close();
    }
  }));
it("the phone opens with what was already said, from what the channel delivered", async () => {
  await withDir("kou-push-history-", async (dir) => {
    const r = await rig(dir);
    r.channel.receive(async (incoming) => {
      await r.channel.send({ user: incoming.user, channel: "push", text: "acá estoy" });
    });

    await post(r.base, "/message", { text: "hola" }, r.token);
    const body = (await (await fetch(`${r.base}/history?limit=20`, { headers: auth(r.token) })).json()) as {
      messages: Array<{ role: string; text: string }>;
    };
    assert.deepEqual(
      body.messages.map((m) => `${m.role}:${m.text}`),
      ["user:hola", "assistant:acá estoy"],
      "history is the conversation, in the order it happened",
    );
    r.close();
  });
});
it("seeds an empty queue from the chat and pairs under the configured name", async () => {
  await withDir("kou-push-seed-", async (dir) => {
    const first = "2025-01-01T00:00:00.000Z";
    const last = "2025-01-02T00:00:00.000Z";
    const voice = join(dir, "inbox", "note.ogg");
    const missing = join(dir, "inbox", "missing.wav");
    const bytes = Buffer.from("OggS");
    mkdirSync(dirname(voice), { recursive: true });
    writeFileSync(voice, bytes);
    await recordTurn(dir, "kou", [
      { role: "user", content: "First", at: first },
      { role: "assistant", content: "[tool:send_message]", at: first },
      { role: "tool", content: '{"delivered":true}', at: first },
      { ...toTranscriptMessage({ role: "assistant", content: [{ type: "text", text: "Second" }] }), at: first },
      { ...toTranscriptMessage({ role: "assistant", content: [{ type: "reasoning", text: "Private" }] }), at: first },
      { role: "assistant", content: "[tool:bash]", at: last },
      { role: "tool", content: '{"command":"pwd","stdout":"Internal"}', at: last },
      { role: "user", content: "[routine:weather] Delivered to user: Last", at: last },
      { role: "user", content: `[audio ${voice} (transcribed)]: hola`, at: last },
      { role: "user", content: `[audio ${missing} (untranscribed)]`, at: last },
    ]);
    await recordTurn(dir, "other", [{ role: "user", content: "Other chat", at: last }]);
    const attachment = { path: voice, mime: "audio/ogg", name: "note.ogg" };
    const expected = [
      { id: 1, role: "user", kind: "user", text: "First", at: first },
      { id: 2, role: "assistant", kind: "message", text: "Second", at: first },
      { id: 3, role: "tool", kind: "progress", text: "bash: pwd", tool: "bash", detail: "pwd", at: last },
      { id: 4, role: "assistant", kind: "message", text: "Last", at: last },
      { id: 5, role: "user", kind: "user", text: "hola", at: last, attachment },
      { id: 6, role: "user", kind: "user", text: "", at: last,
        attachment: { path: missing, mime: "audio/wav", name: "missing.wav" } },
    ];
    let seededEpoch: string | undefined;
    for (const restart of [false, true]) {
      const [channel] = createChannels(["push"], {
        raw: { gateway: { push: { name: " Home ", publicUrl: "http://kou.local" } } },
        push: { dataDir: dir, host: "127.0.0.1", port: 0 },
      });
      assert.ok(channel instanceof PushChannel);
      try {
        const base = `http://127.0.0.1:${await channel.listen()}`;
        const res = await post(base, "/pair", { code: channel.store.newPairCode(), name: "Pixel" });
        assert.equal(res.status, 200);
        const paired = (await res.json()) as { token: string; name?: string; server?: string };
        const name = restart ? "Workshop" : "Home";
        assert.equal(paired.name, name);
        assert.equal(paired.server, "http://kou.local");
        const history = await fetch(`${base}/history`, { headers: auth(paired.token) });
        assert.equal(history.status, 200);
        const { epoch, ...page } = await history.json() as { epoch: string };
        assert.ok(epoch);
        if (restart) assert.equal(epoch, seededEpoch);
        seededEpoch = epoch;
        assert.deepEqual(page, { messages: expected, approvals: [], questions: [], cursor: 6, before: 1, sessionId: "kou", turn: null, call: null });
        const pending = await fetch(`${base}/pending?since=4`, { headers: auth(paired.token) });
        assert.deepEqual(await pending.json(), { cursor: 6, epoch, instanceName: name, events: [
          { id: 5, kind: "user", sessionId: "kou", text: "hola", at: Date.parse(last), attachment },
          { id: 6, kind: "user", sessionId: "kou", text: "", at: Date.parse(last), attachment: expected[5].attachment },
        ] });
        if (!restart) {
          assert.equal((await post(base, "/instance/name", { name: "Invalid" })).status, 401);
          const renamed = await post(base, "/instance/name", { name: " Workshop " }, paired.token);
          assert.equal(renamed.status, 200);
          assert.deepEqual(await renamed.json(), { name: "Workshop" });
          const updated = await fetch(`${base}/pending?since=6`, { headers: auth(paired.token) });
          assert.equal((await updated.json() as { instanceName: string }).instanceName, "Workshop");
        }
        const audio = await fetch(`${base}/media?path=${encodeURIComponent(voice)}`, { headers: auth(paired.token) });
        assert.equal(audio.headers.get("content-type"), "audio/ogg");
        assert.deepEqual(Buffer.from(await audio.arrayBuffer()), bytes);
        const unavailable = await fetch(`${base}/media?path=${encodeURIComponent(missing)}`, { headers: auth(paired.token) });
        assert.equal(unavailable.status, 404);
      } finally {
        channel.stop();
      }
      if (!restart) {
        await recordTurn(dir, "kou", [{ role: "user", content: "Do not import over an existing queue", at: last }]);
      }
    }
  });
});
it("the limits are refused with a reason: the sixth phone, the long text and the big file", async () => {
  await withDir("kou-push-limits-", async (dir) => {
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      devices: new DeviceStore(dir),
      queue: new EventQueue(join(dir, "queue.json")),
      printPairing: false,
    });
    await channel.listen();
    const base = `http://127.0.0.1:${channel.port}`;
    channel.receive(async () => {});

    const pair = async (name: string): Promise<Response> =>
      fetch(`${base}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: channel.store.newPairCode(), name }),
      });

    const tokens: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const res = await pair(`phone ${i}`);
      assert.equal(res.status, 200);
      tokens.push(((await res.json()) as { token: string }).token);
    }
    assert.equal((await post(base, "/pair", { code: "invalid" })).status, 401);
    const sixthCode = channel.store.newPairCode();
    const sixth = await post(base, "/pair", { code: sixthCode });
    assert.equal(sixth.status, 409, "a sixth phone does not fit");
    const sixthBody = (await sixth.json()) as { error: string; code?: string };
    assert.equal(sixthBody.code, "full");
    assert.match(sixthBody.error, /revoke/i, "and the answer says how to make room");

    const phone = tokens[1] ?? "";
    const long = await post(base, "/message", { text: "x".repeat(32_001) }, phone);
    assert.equal(long.status, 413, "a message over 32 000 characters is refused, not cut");
    assert.match(((await long.json()) as { error: string }).error, /32.?000/);
    assert.equal((await post(base, "/message", { text: "x".repeat(32_000) }, phone)).status, 202, "one that fits goes whole");

    const big = await fetch(`${base}/upload?name=grande.bin`, {
      method: "POST",
      headers: { ...auth(phone), "content-type": "application/octet-stream" },
      body: new Uint8Array(51 * 1024 * 1024),
    });
    assert.equal(big.status, 413, "a file over 50 MB is answered, not lost in a 500");
    assert.match(((await big.json()) as { error: string }).error, /50 MB/);

    assert.equal(
      (await post(base, "/devices/revoke", {}, phone)).status,
      200,
      "a phone revokes itself",
    );
    assert.equal((await post(base, "/pair", { code: sixthCode })).status, 200, "revoking one lets the phone pair with the same code");
    channel.stop();
  });
});
it("the history is read back to the beginning, page by page", async () => {
  await withDir("kou-push-history-pages-", async (dir) => {
    const r = await rig(dir);
    r.channel.receive(async () => {});
    for (const text of ["uno", "dos", "tres", "cuatro", "cinco"]) await r.channel.send({ user: "owner", channel: "push", text });

    type Page = { messages: Array<{ id: number; text: string }>; before: number | null; cursor: number; epoch: string };
    const page = async (query: string): Promise<Page> =>
      (await (await fetch(`${r.base}/history?${query}`, { headers: auth(r.token) })).json()) as Page;

    const newest = await page("limit=2");
    assert.deepEqual(newest.messages.map((m) => m.text), ["cuatro", "cinco"], "the newest page comes first");
    const middle = await page(`limit=2&before=${newest.before ?? 0}`);
    assert.deepEqual(middle.messages.map((m) => m.text), ["dos", "tres"]);
    const oldest = await page(`limit=2&before=${middle.before ?? 0}`);
    assert.deepEqual(oldest.messages.map((m) => m.text), ["uno"]);
    const end = await page(`limit=2&before=${oldest.before ?? 0}`);
    assert.deepEqual([end.messages.length, end.before], [0, null], "past the first message there is nothing older");
    assert.ok(newest.epoch);
    for (const { cursor, epoch } of [newest, middle, oldest, end]) {
      assert.deepEqual([cursor, epoch], [5, newest.epoch]);
    }
    r.close();
  });
});
it("scopes active subagents to the chat session that delegated them", () =>
  withDir("kou-push-subagents-", async (dir) => {
    const alpha = createSession(dir, "Alpha");
    const beta = createSession(dir, "Beta");
    const r = await rig(dir, {
      dataDir: dir,
      resolveSession: (id) => resolveSessionId(dir, id),
      subagents: (sessionId) => {
        const items = activeSubagents()
          .filter((item) => item.sessionId === sessionId)
          .map(({ id, name }) => ({ id, name }));
        return { active: items.length, items };
      },
    });
    const active = async () => {
      r.channel.subagentsChanged(activeSubagents());
      const pending = (await (await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })).json()) as {
        events: Array<{ kind: string; sessionId?: string; active?: number; items?: Array<{ id: string; name: string }> }>;
      };
      return pending.events
        .filter((event) => event.kind === "subagents")
        .map(({ sessionId, active: count, items }) => ({ sessionId, active: count, items }));
    };
    const history = async (sessionId: string) =>
      (await (await fetch(`${r.base}/history?sessionId=${sessionId}`, { headers: auth(r.token) })).json()) as {
        subagents: { active: number; items: Array<{ id: string; name: string }> };
      };
    try {
      activeRuns.set("worker-a", { controller: new AbortController(), name: "Writer", sessionId: alpha.id });
      assert.deepEqual(await active(), [
        { sessionId: alpha.id, active: 1, items: [{ id: "worker-a", name: "Writer" }] },
      ]);
      assert.deepEqual((await history(alpha.id)).subagents, {
        active: 1,
        items: [{ id: "worker-a", name: "Writer" }],
      });
      assert.deepEqual((await history(beta.id)).subagents, { active: 0, items: [] });

      activeRuns.set("worker-b", { controller: new AbortController(), name: "Reader", sessionId: beta.id });
      assert.deepEqual((await active()).at(-1), {
        sessionId: beta.id,
        active: 1,
        items: [{ id: "worker-b", name: "Reader" }],
      });

      activeRuns.delete("worker-a");
      assert.deepEqual((await active()).at(-1), { sessionId: alpha.id, active: 0, items: [] });
      assert.deepEqual((await history(beta.id)).subagents, {
        active: 1,
        items: [{ id: "worker-b", name: "Reader" }],
      });

      activeRuns.set("worker-c", { controller: new AbortController(), name: "Late", sessionId: alpha.id });
      await active();
      deleteSession(dir, alpha.id);
      const before = (await active()).length;
      activeRuns.delete("worker-c");
      assert.equal((await active()).length, before, "a finished worker only notifies its session while it still exists");
      assert.deepEqual((await history(beta.id)).subagents, {
        active: 1,
        items: [{ id: "worker-b", name: "Reader" }],
      });
    } finally {
      activeRuns.delete("worker-a");
      activeRuns.delete("worker-b");
      activeRuns.delete("worker-c");
      r.close();
    }
  }));
it("keeps the complete log beyond one poll batch", () => {
  const long = new EventQueue();
  for (let i = 0; i < 320; i += 1) long.push({ kind: "message", text: `m${i}` });
  assert.deepEqual([long.since(0).length, long.since(0)[0]?.id], [320, 1], "300 is no longer a ceiling");
});
