// The sessions tool lists the profile's chat sessions, creates and renames them when the
// person asks, and lets the agent bind a routine or notification to the right one.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createSession, defaultSessionId, deleteSession } from "../session/sessions.js";
import { appendMessages } from "../session/store.js";
import { EventQueue } from "../gateway/push/queue.js";
import { createBaseTools } from "./base.js";
import { Policy } from "./policy.js";
import { withRunScope } from "./run-scope.js";
import { runExecute } from "../testing/toolkit.js";
import { withDir } from "../testing/tmp.js";

describe("the sessions tool", () => {
  it("lists the profile's sessions with id, name, default and last activity", () =>
    withDir("kou-sessions-tool-", async (dataDir) => {
      createSession(dataDir, "Finanzas");
      createSession(dataDir, "Viajes");
      const tools = createBaseTools({ dataDir, policy: new Policy({ dataDir }), ungated: true });
      const result = (await runExecute(tools.sessions, { action: "list" })) as {
        sessions: Array<{ id: string; name: string; default: boolean; lastAt: string }>;
      };
      assert.deepEqual(result.sessions.map((session) => [session.name, session.default]), [["Kou", true], ["Finanzas", false], ["Viajes", false]]);
      for (const session of result.sessions) {
        assert.match(session.id, /\S/);
        assert.match(session.lastAt, /\d{4}-\d{2}-\d{2}T/);
      }
      assert.deepEqual(await runExecute(tools.sessions, {}), result, "the default action is list");
    }));

  it("creates and renames sessions on request, rejects invalid ones and refuses routine runs", () =>
    withDir("kou-sessions-tool-write-", async (dataDir) => {
      let changed = 0;
      const tools = createBaseTools({ dataDir, policy: new Policy({ dataDir }), ungated: true, sessionsChanged: () => { changed += 1; } });
      const created = (await runExecute(tools.sessions, { action: "create", name: "Viajes" })) as {
        ok: boolean;
        session: { id: string; name: string; default: boolean };
      };
      assert.deepEqual([created.ok, created.session.name, created.session.default, changed], [true, "Viajes", false, 1]);
      assert.match(created.session.id, /\S/);

      const duplicate = (await runExecute(tools.sessions, { action: "create", name: "viajes" })) as { ok: boolean; error: string };
      assert.deepEqual([duplicate.ok, /already exists/.test(duplicate.error)], [false, true]);
      const missing = (await runExecute(tools.sessions, { action: "create" })) as { ok: boolean };
      assert.equal(missing.ok, false);
      assert.equal(changed, 1, "refused calls do not announce a change");

      const renamed = (await runExecute(tools.sessions, { action: "rename", id: created.session.id, name: "Planes" })) as {
        ok: boolean;
        session: { id: string; name: string };
      };
      assert.deepEqual([renamed.ok, renamed.session.id, renamed.session.name, changed], [true, created.session.id, "Planes", 2]);
      assert.equal(((await runExecute(tools.sessions, { action: "rename", id: "missing", name: "X" })) as { ok: boolean }).ok, false);

      const fromRoutine = (await withRunScope(
        { sendRef: { used: false, silent: false }, routineName: "nightly", nonInteractive: true },
        () => runExecute(tools.sessions, { action: "create", name: "No" }),
      )) as { ok: boolean };
      assert.equal(fromRoutine.ok, false);
      assert.equal(changed, 2);

      const listed = (await runExecute(tools.sessions, {})) as { sessions: Array<{ name: string }> };
      assert.deepEqual(listed.sessions.map((session) => session.name), ["Kou", "Planes"]);
    }));

  it("search_history reads the current session unless another one, or all of them, are asked for", () =>
    withDir("kou-sessions-history-", async (dataDir) => {
      const finanzas = createSession(dataDir, "Finanzas");
      const viajes = createSession(dataDir, "Viajes");
      const base = defaultSessionId(dataDir);
      const queue = new EventQueue(join(dataDir, "push", "queue.json"));
      queue.push({ kind: "user", text: "pagué el alquiler", sessionId: finanzas.id });
      queue.push({ kind: "user", text: "reservé el vuelo", sessionId: viajes.id });
      queue.push({ kind: "user", text: "hola por defecto" });
      await appendMessages(dataDir, finanzas.id, [{ role: "user", content: "transcript alquiler" }]);
      await appendMessages(dataDir, viajes.id, [{ role: "user", content: "transcript vuelo" }]);
      await appendMessages(dataDir, base, [{ role: "user", content: "transcript defecto" }]);
      const tools = createBaseTools({ dataDir, policy: new Policy({ dataDir }), ungated: true });
      const search = (scope: { sessionId?: string; chatSessionId?: string }, input: Record<string, unknown>) =>
        withRunScope({ sendRef: { used: false, silent: false }, ...scope }, () => runExecute(tools.search_history, input));
      const chatTexts = (value: unknown): string[] =>
        ((value as { messages?: Array<{ text?: string }> }).messages ?? []).map((message) => message.text ?? "");
      const finChat = chatTexts(await search({ sessionId: "routine-1", chatSessionId: finanzas.id }, { view: "chat" }));
      assert.deepEqual([finChat.length, /pagué el alquiler/.test(finChat[0] ?? ""), /reservé el vuelo/.test(finChat[0] ?? "")], [1, true, false]);
      const viaChat = chatTexts(await search({ sessionId: viajes.id, chatSessionId: viajes.id }, { view: "chat", keyword: "vuelo" }));
      assert.deepEqual([viaChat.length, /reservé el vuelo/.test(viaChat[0] ?? "")], [1, true]);
      const defaultChat = chatTexts(await search({}, { view: "chat" }));
      assert.deepEqual([defaultChat.length, /hola por defecto/.test(defaultChat[0] ?? "")], [1, true]);
      const finTranscript = (await search({ chatSessionId: finanzas.id }, { view: "transcript", keyword: "transcript" })) as {
        matches: Array<{ session: string }>;
      };
      assert.deepEqual(finTranscript.matches.map((match) => match.session), [finanzas.id]);
      const viaTranscript = (await search({ chatSessionId: viajes.id }, { view: "transcript", keyword: "alquiler" })) as typeof finTranscript;
      assert.equal(viaTranscript.matches.length, 0);

      const here = { chatSessionId: base };
      const flight = await search(here, { session: viajes.id }) as { messages: Array<{ id: number; text: string }> };
      assert.deepEqual(chatTexts(flight), ["reservé el vuelo"]);
      type Matches = { matches: Array<{ session: string; sessionName?: string }> };
      const rent = await search(here, { view: "transcript", session: finanzas.id, keyword: "transcript" }) as Matches;
      assert.deepEqual(rent.matches.map((match) => match.session), [finanzas.id]);
      await assert.rejects(search(here, { session: "missing" }), /Session not found: missing/);

      for (const agent of ["session-worker", "routine-run", "collector:watch"]) {
        await appendMessages(dataDir, agent, [{ role: "user", content: "transcript internal" }]);
      }
      deleteSession(dataDir, finanzas.id);
      const chats = await search(here, { session: "all" }) as { messages: Array<{ text: string; sessionName: string }> };
      assert.deepEqual(chats.messages.map((message) => [message.text, message.sessionName]), [["reservé el vuelo", "Viajes"], ["hola por defecto", "Kou"]]);
      const byId = await search(here, { session: "all", id: flight.messages[0]!.id });
      assert.deepEqual(chatTexts(byId), ["reservé el vuelo"]);
      const everywhere = await search(here, { view: "transcript", session: "all", keyword: "transcript" }) as Matches;
      assert.deepEqual(everywhere.matches.map((match) => match.sessionName).sort(), ["Kou", "Viajes"]);
      await assert.rejects(search(here, { session: finanzas.id }), /Session not found/);
    }));
});
