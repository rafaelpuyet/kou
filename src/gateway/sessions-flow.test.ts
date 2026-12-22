// Named chat sessions: the registry HTTP routes, per-session transcripts and concurrent turns.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import { withDir } from "../testing/toolkit.js";
import { Session, createSession, defaultSessionId, ensureSessions, loadTranscript, resolveSessionId } from "../session/index.js";
import { loadRoutineJobs, routineJobsFile } from "../routine/store.js";
import { Gateway } from "./gateway.js";
import { PushChannel } from "./push/channel.js";
import { normalizeModelProfiles } from "../llm/model-profiles.js";

async function untilAsync(pred: () => Promise<boolean>, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await pred()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

async function rig(dir: string, onSessionsChanged?: () => void, extra: Record<string, unknown> = {}) {
  const channel = new PushChannel({
    port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false,
    resolveSession: (id) => resolveSessionId(dir, id),
    ...(onSessionsChanged !== undefined ? { onSessionsChanged } : {}),
    ...extra,
  });
  await channel.listen();
  const base = `http://127.0.0.1:${channel.port}`;
  const res = await fetch(`${base}/pair`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: channel.store.newPairCode(), name: "Phone" }),
  });
  const { token } = (await res.json()) as { token: string };
  const headers = { authorization: `Bearer ${token}` };
  return {
    channel, base,
    get: async (path: string) => fetch(`${base}${path}`, { headers }),
    post: async (path: string, body: unknown) => fetch(`${base}${path}`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    }),
    close: () => channel.stop(),
  };
}

describe("chat sessions", () => {
  it("lists, creates, renames and deletes sessions, cascading their routines", () =>
    withDir("kou-sessions-http-", async (dir) => {
      ensureSessions(dir);
      let changed = 0;
      const r = await rig(dir, () => { changed += 1; });
      try {
        const initial = (await (await r.get("/sessions")).json()) as { sessions: Array<{ id: string; default: boolean }> };
        assert.deepEqual(initial.sessions.map((s) => [s.id, s.default]), [["kou", true]]);

        const created = await r.post("/sessions", { name: "Finanzas" });
        assert.equal(created.status, 201);
        const fin = ((await created.json()) as { session: { id: string; name: string } }).session;
        assert.equal(fin.name, "Finanzas");
        assert.equal((await r.post("/sessions", { name: "finanzas" })).status, 409);
        assert.equal((await r.post("/sessions", { name: "  " })).status, 400);

        const work = await r.post("/sessions", { name: "Work" });
        assert.equal(work.status, 201);
        const workSession = ((await work.json()) as { session: { id: string } }).session;

        const renamed = await r.post("/sessions/rename", { id: fin.id, name: "Money" });
        assert.equal(renamed.status, 200);
        assert.equal(((await renamed.json()) as { session: { name: string } }).session.name, "Money");
        assert.equal((await r.post("/sessions/rename", { id: "nope", name: "X" })).status, 404);
        assert.equal((await r.post("/sessions/rename", { id: fin.id, name: "Kou" })).status, 409);

        const job = (name: string, sessionId?: string) => ({
          name, schedule: { kind: "daily", hour: 9, minute: 0 }, prompt: "do it", paused: false,
          createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
        mkdirSync(dirname(routineJobsFile(dir)), { recursive: true });
        writeFileSync(routineJobsFile(dir), JSON.stringify([job("fin-job", fin.id), job("work-job", workSession.id), job("sys-job")]));

        const deleted = await r.post("/sessions/delete", { id: fin.id });
        assert.equal(deleted.status, 200);
        assert.deepEqual(await deleted.json(), { deleted: fin.id, defaultId: "kou" });
        assert.deepEqual((await loadRoutineJobs(dir)).map((record) => record.name), ["work-job", "sys-job"],
          "the deleted session takes its routines, never the system ones");

        assert.equal((await r.post("/sessions/delete", { id: workSession.id })).status, 200);
        const last = await r.post("/sessions/delete", { id: "kou" });
        assert.equal(last.status, 409);
        assert.equal(((await last.json()) as { error: string }).error, "last_session");
        assert.equal(changed, 5, "create, create, rename, delete, delete all resync routines");
        const pending = (await (await r.get("/pending?since=0&wait=0")).json()) as { events: Array<{ kind: string }> };
        assert.deepEqual(pending.events.map((event) => event.kind), Array(5).fill("sessions-changed"),
          "every session mutation announces the change so connected apps reload the list");
        assert.equal(((await (await r.get("/sessions")).json()) as { sessions: unknown[] }).sessions.length, 1);
      } finally {
        r.close();
      }
    }));

  it("assigns a model profile to a session by id or name and validates it", () =>
    withDir("kou-sessions-profile-", async (dir) => {
      ensureSessions(dir);
      const live = normalizeModelProfiles({
        default: { name: "Base", primary: { provider: "openai", model: "gpt-4o-mini" } },
        fast: { name: "Fast", primary: { provider: "openai", model: "gpt-4o-mini" } },
      });
      const r = await rig(dir, undefined, { modelProfiles: { list: () => live, replace: () => undefined } });
      try {
        const created = await r.post("/sessions", { name: "Trabajo" });
        const session = ((await created.json()) as { session: { id: string; modelProfile?: string } }).session;
        assert.equal(session.modelProfile, undefined, "new sessions start on the default profile");
        const assigned = await r.post("/sessions/profile", { id: session.id, profile: "Fast" });
        assert.equal(assigned.status, 200);
        assert.equal(((await assigned.json()) as { session: { modelProfile?: string } }).session.modelProfile, "fast", "the display name resolves to its stable id");
        const listed = (await (await r.get("/sessions")).json()) as { sessions: Array<{ id: string; modelProfile?: string }> };
        assert.equal(listed.sessions.find((entry) => entry.id === session.id)?.modelProfile, "fast");
        assert.equal((await r.post("/sessions/profile", { id: session.id, profile: "nope" })).status, 400);
        const cleared = await r.post("/sessions/profile", { id: session.id, profile: "" });
        assert.equal(cleared.status, 200);
        assert.equal(((await cleared.json()) as { session: { modelProfile?: string } }).session.modelProfile, undefined);
        assert.equal((await r.post("/sessions/profile", { id: "missing", profile: "default" })).status, 404);
      } finally {
        r.close();
      }
    }));

  it("keeps each session's transcript and history apart, using the default when omitted", () =>
    withDir("kou-sessions-history-", async (dir) => {
      ensureSessions(dir);
      const b = createSession(dir, "B");
      const r = await rig(dir);
      const gateway = new Gateway({
        channels: [r.channel],
        session: new Session({ dataDir: dir, agentId: defaultSessionId(dir) }),
        resolveSession: (id) => resolveSessionId(dir, id),
        handle: async (text, ctx) => { await ctx.deliver?.(`echo: ${text}`); return `echo: ${text}`; },
      });
      try {
        r.channel.receive(async (incoming) => { await gateway.incoming(incoming); });
        assert.equal((await r.post("/message", { text: "hola B", sessionId: b.id })).status, 202);
        await untilAsync(async () => (await loadTranscript(dir, b.id)).length >= 2);
        const transcriptB = (await loadTranscript(dir, b.id)).map((m) => m.content);
        assert.equal(transcriptB[0], "hola B");
        assert.match(transcriptB[1] ?? "", /^echo: \[msg:\d+\] hola B$/);
        assert.deepEqual(await loadTranscript(dir, "kou"), [], "nothing leaked to the default");

        assert.equal((await r.post("/message", { text: "hola default" })).status, 202);
        await untilAsync(async () => (await loadTranscript(dir, "kou")).length >= 2);
        const transcriptDefault = (await loadTranscript(dir, "kou")).map((m) => m.content);
        assert.equal(transcriptDefault[0], "hola default");
        assert.match(transcriptDefault[1] ?? "", /^echo: \[msg:\d+\] hola default$/);

        type History = { sessionId: string; messages: Array<{ kind: string; text: string }> };
        const historyB = (await (await r.get(`/history?sessionId=${b.id}`)).json()) as History;
        assert.equal(historyB.sessionId, b.id);
        assert.deepEqual(historyB.messages.map((m) => m.kind), ["user", "message"]);
        assert.equal(historyB.messages[0]?.text, "hola B");
        assert.match(historyB.messages[1]?.text ?? "", /^echo: \[msg:\d+\] hola B$/);
        const historyDefault = (await (await r.get("/history")).json()) as History;
        assert.equal(historyDefault.sessionId, "kou");
        assert.deepEqual(historyDefault.messages.map((m) => m.kind), ["user", "message"]);
        assert.equal(historyDefault.messages[0]?.text, "hola default");
        assert.match(historyDefault.messages[1]?.text ?? "", /^echo: \[msg:\d+\] hola default$/);

        assert.equal((await r.post("/message", { text: "x", sessionId: "missing" })).status, 404);
        assert.equal((await r.get("/history?sessionId=missing")).status, 404);
      } finally {
        gateway.close();
        await gateway.drain();
        r.close();
      }
    }));

  it("runs two sessions at once and only a new message in the same session interrupts it", () =>
    withDir("kou-sessions-concurrent-", async (dir) => {
      ensureSessions(dir);
      const b = createSession(dir, "B");
      const r = await rig(dir);
      let aStarted!: () => void;
      const aRunning = new Promise<void>((resolve) => { aStarted = resolve; });
      let aAborted = false;
      const gateway = new Gateway({
        channels: [r.channel],
        session: new Session({ dataDir: dir, agentId: defaultSessionId(dir) }),
        resolveSession: (id) => resolveSessionId(dir, id),
        handle: async (text, ctx) => {
          if (text.endsWith("slow A")) {
            aStarted();
            await new Promise<void>((resolve) => {
              const stop = (): void => { aAborted = true; resolve(); };
              if (ctx.signal.aborted) stop();
              else ctx.signal.addEventListener("abort", stop, { once: true });
            });
            throw ctx.signal.reason ?? new Error("aborted");
          }
          await ctx.deliver?.(`echo: ${text}`);
          return `echo: ${text}`;
        },
      });
      try {
        r.channel.receive(async (incoming) => { await gateway.incoming(incoming).catch(() => undefined); });
        assert.equal((await r.post("/message", { text: "slow A" })).status, 202);
        await aRunning;
        assert.equal(gateway.isBusy("kou"), true);

        assert.equal((await r.post("/message", { text: "fast B", sessionId: b.id })).status, 202);
        await untilAsync(async () => (await loadTranscript(dir, b.id)).length >= 2);
        assert.equal(aAborted, false, "session B does not interrupt session A");
        assert.equal(gateway.isBusy("kou"), true, "A is still running while B finished");

        assert.equal((await r.post("/message", { text: "second A" })).status, 202);
        await untilAsync(async () =>
          (await loadTranscript(dir, "kou")).some((m) => m.content.includes("second A") && m.content.startsWith("echo:")),
        );
        assert.equal(aAborted, true, "only a new message in A interrupts A");
        const transcriptB = (await loadTranscript(dir, b.id)).map((m) => m.content);
        assert.equal(transcriptB[0], "fast B");
        assert.match(transcriptB[1] ?? "", /^echo: \[msg:\d+\] fast B$/);
        assert.equal(gateway.isBusy("kou"), false);
      } finally {
        gateway.close();
        await gateway.drain();
        r.close();
      }
    }));
});
