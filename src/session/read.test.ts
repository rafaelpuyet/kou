// Reading the session back: the visible conversation, the pending window,
// structured rows, full-text search and the facade that records a turn.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Session } from "./session.js";
import { readConversation } from "./conversation.js";
import { searchTranscript } from "./search.js";
import { searchChat } from "./chat-search.js";
import { EventQueue } from "../gateway/push/queue.js";
import { appendMessages, loadTranscript, loadTranscriptFrom, saveSummary, withDb } from "./store.js";
import type { TranscriptMessage } from "./store.js";
import { withDir } from "../testing/tmp.js";
import { toTranscriptMessage } from "../llm/messages.js";

describe("the visible conversation", () => {
  const at = "2026-11-17T12:00:00.000Z";
  const call = (tool: string): TranscriptMessage => ({ role: "assistant", content: `[tool:${tool}]` });
  const send = call("send_message");
  const delivered: TranscriptMessage = { role: "tool", content: '{"delivered":true}' };
  const routine: TranscriptMessage = { role: "user", content: `[routine:weather @ ${at}] Delivered to user: Rain today.` };
  const tm = (content: unknown[]) => toTranscriptMessage({ role: "assistant", content: content as never });
  const tr = (content: unknown[]) => toTranscriptMessage({ role: "tool", content: content as never });
  const withConversation = (rows: TranscriptMessage[], check: (read: (limit: number) => ReturnType<typeof readConversation>) => void) =>
    withDir("kou-conversation-", async (dir) => {
      await appendMessages(dir, "kou", rows.map((row) => ({ at, ...row })));
      check((limit) => readConversation(dir, "kou", limit));
    });

  it("shows user text and audio, and routine deliveries as clean assistant text", () => {
    const spoken = join("inbox", "voice note.OGG");
    const silent = join("inbox", "silent.m4a");
    return withConversation([
      { role: "user", content: "Hello" },
      { role: "user", content: `[Tue Nov 17, 12:00] [audio ${spoken} (transcribed)]: hola` },
      { role: "user", content: `[audio ${silent} (untranscribed)] escucha` },
      routine, { role: "user", content: `[routine:weather @ ${at}] Queued for delivery: Rain today.` },
    ], (read) => assert.deepEqual(read(10), [
      { kind: "user", text: "Hello", at },
      { kind: "user", text: "hola", at, attachment: { path: spoken, mime: "audio/ogg", name: "voice note.OGG" } },
      { kind: "user", text: "escucha", at, attachment: { path: silent, mime: "audio/mp4", name: "silent.m4a" } },
      { kind: "message", text: "Rain today.", at, routine: "weather" },
      { kind: "message", text: "Rain today.", at, routine: "weather" },
    ]));
  });

  it("shows delivered bubbles in order, hides the call and reasoning, and leaks no private text", () =>
    withConversation([
      send, delivered, { role: "assistant", content: "" }, tm([{ type: "text", text: "Done." }]),
      tm([{ type: "tool-call", toolName: "send_message", toolCallId: "send", input: { bubbles: [{ media: ["report.pdf"] }, { text: "Summary" }] } }]),
      tr([{ type: "tool-result", toolName: "send_message", toolCallId: "send", output: { type: "json", value: { delivered: true } } }]),
      tm([{ type: "text", text: "Private." }]), tm([{ type: "reasoning", text: "Private reasoning." }]),
      { role: "assistant", content: "Private before sending." }, send, { role: "tool", content: '{"delivered":false}' },
      { role: "assistant", content: "Private after failure." }, send, delivered,
      { role: "user", content: "New turn" }, { role: "assistant", content: "Private in the new turn." },
      tm([{ type: "tool-call", toolName: "send_message", toolCallId: "send-1", input: { text: "Done." } }]),
      tr([{ type: "tool-result", toolName: "send_message", toolCallId: "send-1", output: { type: "json", value: { delivered: true } } }]),
      { role: "assistant", content: "Private after successful delivery." },
      { role: "assistant", content: "Done." }, { role: "assistant", content: "Private after the visible text." },
    ], (read) => assert.deepEqual(read(10), [
      { kind: "message", text: "Done.", at },
      { kind: "message", text: "", media: ["report.pdf"], at },
      { kind: "message", text: "Summary", at },
      { kind: "user", text: "New turn", at },
      { kind: "message", text: "Done.", at },
    ])));

  it("shows only the command, path, or query from tool results, and an unpaired call without detail", () =>
    withConversation([
      tm([{ type: "text", text: "Private preparation." }, { type: "tool-call", toolName: "bash", toolCallId: "bash-1", input: {} }, { type: "tool-call", toolName: "read", toolCallId: "read-1", input: {} }]),
      tr([
        { type: "tool-result", toolName: "read", toolCallId: "read-1", output: { type: "json", value: { path: "docs/notes.txt", content: "Internal file" } } },
        { type: "tool-result", toolName: "bash", toolCallId: "bash-1", output: { type: "json", value: { command: "ls", stdout: "Internal output" } } },
      ]),
      call("search_files"), { role: "tool", content: '{"path":".","query":"weather","matches":[]}' }, call("x"),
    ], (read) => assert.deepEqual(read(10), [
      { kind: "progress", text: "", tool: "bash", detail: "ls", at },
      { kind: "progress", text: "", tool: "read", detail: "docs/notes.txt", at },
      { kind: "progress", text: "", tool: "search_files", detail: "weather", at },
      { kind: "progress", text: "", tool: "x", at },
    ])));

  it("omits closings, silence, blank rows, bracketed control messages and failed routines", () =>
    withConversation([
      send, delivered,
      ...["[SILENT]", "Closed.", "Turn closed.", "", "  ", "[internal]"].map((content): TranscriptMessage => ({ role: "assistant", content })),
      { role: "assistant", content: "Private after the close." }, { role: "user", content: "[routine:weather] Failed: Internal" },
    ], (read) => assert.deepEqual(read(10), [])));

  it("ignores named internal user rows while keeping the person's messages and routine deliveries", () =>
    withConversation([
      { role: "user", content: "Hello" },
      ...["routine_notification", "approval", "todo_followup", "delegate_task", "voice"].map(
        (name): TranscriptMessage => ({ role: "user", name, content: `internal ${name}` }),
      ),
      routine,
    ], (read) => assert.deepEqual(read(10), [
      { kind: "user", text: "Hello", at },
      { kind: "message", text: "Rain today.", at, routine: "weather" },
    ])));

  it("limits the latest visible entries and keeps them in order", () =>
    withConversation([
      { role: "user", content: "Any news?" }, send, delivered, tm([{ type: "text", text: "All good." }]),
      tm([{ type: "reasoning", text: "Private follow-up." }]), routine,
    ], (read) => {
      const visible = [
        { kind: "user", text: "Any news?", at },
        { kind: "message", text: "All good.", at },
        { kind: "message", text: "Rain today.", at, routine: "weather" },
      ];
      assert.deepEqual([read(3), read(2), read(0)], [visible, visible.slice(1), []]);
    }));
});

describe("the store and its facade", () => {
  it("reads the pending window, saves structured rows and keeps profiles apart", () =>
    withDir("kou-store-", async (dataDir) => {
      await appendMessages(dataDir, "kou", [
        { role: "user", content: "old 1" }, { role: "assistant", content: "old 2" },
        { role: "user", content: "pending 3" }, { role: "assistant", content: "pending 4" },
      ]);
      assert.deepEqual((await loadTranscriptFrom(dataDir, "kou", 2)).map((m) => m.content), ["pending 3", "pending 4"]);
      assert.deepEqual(await loadTranscriptFrom(dataDir, "kou", 99), []);
      assert.equal((await loadTranscriptFrom(dataDir, "kou", 0)).length, 4);
      const rawTool = JSON.stringify({ role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read", output: "hi" }] });
      await appendMessages(dataDir, "kou", [{ role: "tool", content: "hi", raw: rawTool }]);
      assert.equal((await loadTranscript(dataDir, "kou")).at(-1)?.raw, rawTool);
    }));

  it("keeps a session batch whole when saving a later message fails", () =>
    withDir("kou-session-atomic-", async (dir) => {
      await appendMessages(dir, "kou", [{ role: "user", content: "before" }]);
      withDb(dir, (db) => db.exec("CREATE TRIGGER reject_tool BEFORE INSERT ON messages WHEN NEW.role = 'tool' BEGIN SELECT RAISE(ABORT, 'write failed'); END"));
      await assert.rejects(appendMessages(dir, "kou", [{ role: "assistant", content: "call" }, { role: "tool", content: "result" }]), /write failed/);
      assert.deepEqual((await loadTranscript(dir, "kou")).map((message) => message.content), ["before"]);
    }));

  it("records a turn where it belongs, routes to a supplied session and follows the compaction cursor", () =>
    withDir("kou-session-", async (dir) => {
      const session = new Session({ dataDir: dir, agentId: "kou" });
      assert.equal(await session.initCursor(), 0, "a fresh agent has no cursor");
      await session.recordTurn([{ role: "user", content: "hola" }, { role: "assistant", content: "buenas" }]);
      assert.deepEqual((await loadTranscript(dir, "kou")).map((m) => m.content), ["hola", "buenas"]);
      await session.recordTurn([{ role: "user", content: "to-gateway" }], "gateway:42");
      assert.deepEqual((await loadTranscript(dir, "gateway:42")).map((m) => m.content), ["to-gateway"]);
      await session.recordTurn([]);
      assert.equal((await loadTranscript(dir, "kou")).length, 2, "an empty turn writes nothing");
      await saveSummary(dir, "kou", "summary body", 2);
      assert.equal(await session.initCursor(), 2);
    }));
});

describe("searching", () => {
  it("finds a message in every session, takes punctuation literally and indexes new rows", () =>
    withDir("kou-fts-", async (dir) => {
      await appendMessages(dir, "kou", [{ role: "user", content: "the key is giraffe" }, { role: "user", content: "100% safe_yes" }]);
      await appendMessages(dir, "other", [{ role: "user", content: "giraffe also here" }]);
      assert.deepEqual([...(await searchTranscript(dir, "giraffe", 10))].map((m) => m.session).sort(), ["kou", "other"]);
      assert.equal((await searchTranscript(dir, "100% safe_yes", 10)).length, 1, "the query is literal");
      assert.equal((await searchTranscript(dir, "platypus", 10)).length, 0);
      await appendMessages(dir, "kou", [{ role: "user", content: "second hippo" }]);
      const hippo = await searchTranscript(dir, "hippo", 10);
      assert.deepEqual([hippo.length, /hippo/.test(hippo[0]?.snippet ?? "")], [1, true]);
    }));

  it("combines date and text filters while preserving media, calls and reactions without tool activity", () =>
    withDir("kou-chat-search-", async (dir) => {
      const queue = new EventQueue(join(dir, "push", "queue.json"));
      const at = Date.parse("2026-11-10T12:00:00Z");
      const user = queue.push({ kind: "user", text: "report", at, attachment: { path: "inbox/a.ogg", name: "a.ogg", mime: "audio/ogg" } });
      queue.push({ kind: "reaction", messageId: user.id, emoji: "👍", at });
      queue.push({ kind: "progress", tool: "read", detail: "report", at });
      queue.push({ kind: "call", durationSeconds: 10, turns: [{ role: "user", text: "spoken report", at }], at });
      queue.push({ kind: "message", text: "previous report", at: at - 86400000 });
      const found = await searchChat(dir, { keyword: "report", from: "2026-11-10T00:00:00Z", to: "2026-11-11T00:00:00Z" });
      assert.equal(found.length, 2);
      assert.equal(found[0]?.reaction, "👍");
      assert.deepEqual(found[0]?.attachment, { path: "inbox/a.ogg", name: "a.ogg", mime: "audio/ogg" });
      assert.equal(found[1]?.kind, "call");
      assert.equal((await searchChat(dir, { limit: 1 }))[0]?.kind, "call");
      await assert.rejects(searchChat(dir, { from: "not-a-date" }), /Invalid date/);
      const question = queue.push({ kind: "question", question: "Confirm?", options: ["Yes", "No"], expiresAt: at + 60000 });
      queue.push({ kind: "view", viewId: "v-1", title: "Summary", code: "<p>hello</p>", format: "html" });
      const byId = await searchChat(dir, { id: question.id });
      assert.deepEqual([byId.length, byId[0]?.kind, byId[0]?.question, byId[0]?.options], [1, "question", "Confirm?", ["Yes", "No"]]);
      assert.equal((await searchChat(dir, { id: 99999 })).length, 0);
      assert.equal((await searchChat(dir, { keyword: "Confirm" }))[0]?.kind, "question");
      const attached = queue.push({ kind: "user", text: "look", todo: { id: "t-1", title: "Find something about Goku", due: "2026-12-20" }, at });
      const byTask = await searchChat(dir, { keyword: "goku" });
      assert.deepEqual([byTask.length, byTask[0]?.id, byTask[0]?.todo], [1, attached.id, { id: "t-1", title: "Find something about Goku", due: "2026-12-20" }]);
    }));
});
