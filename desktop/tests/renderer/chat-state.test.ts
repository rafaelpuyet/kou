import { describe, expect, it } from "vitest";
import { parseHistoryPage, parsePushEvent } from "../../src/renderer/src/api/models";
import { groupFailureRows, groupToolRows } from "../../src/renderer/src/components/chat/ChatTimeline";
import { buildTimelineRows, currentItems, waitsForCall } from "../../src/renderer/src/components/chat/helpers";
import { pendingActionCount, pendingActionKinds } from "../../src/renderer/src/lib/attention";
import {
  applyServerEvent,
  chatFromHistoryPage,
  emptyChat,
  prependHistoryPage,
  type AssistantMessageItem,
  type TimelineItem,
  type UserMessageItem,
} from "../../src/renderer/src/store/chat";
import { useAppStore } from "../../src/renderer/src/store/app";

function user(key: string, text: string, at: number): UserMessageItem {
  return { kind: "user", key, id: Number(key.replace(/\D/g, "")) || 0, text, at, attachments: [] };
}

function _assistant(key: string, text: string, at: number): AssistantMessageItem {
  return {
    kind: "assistant",
    key,
    id: Number(key.replace(/\D/g, "")) || 0,
    text,
    at,
    attachments: [],
  };
}

describe("chat item state", () => {
  it("keeps confirmed changes separate from surrounding steps, live and after reload", () => {
    const data = ["", "", "task-created", "task-closed", "routine-created", "routine-edited", "routine-paused", "routine-resumed", "routine-deleted", "", ""].map((outcome, id) => ({
      id: id + 1, kind: "progress", role: "tool", at: 1000 + id, detail: "Example", outcome,
      tool: outcome?.startsWith("routine-") ? "routine" : outcome ? "todo" : "read",
    }));
    const live = data.reduce((chat, raw) => applyServerEvent(chat, parsePushEvent(raw)).chat, emptyChat());
    const history = chatFromHistoryPage(parseHistoryPage({ messages: data }), emptyChat());
    for (const chat of [live, history]) {
      const rows = groupToolRows(buildTimelineRows(chat.items));
      expect(rows.filter(r => r.type === "tools")).toHaveLength(2);
      expect(rows.flatMap(r => r.type === "item" && r.item.kind === "tool" ? [r.item.outcome] : []))
        .toEqual(["task-created", "task-closed", "routine-created", "routine-edited", "routine-paused", "routine-resumed", "routine-deleted"]);
    }
  });

  it("announces which model a turn is retrying with", () => {
    const status = (id: number, phase: string, detail?: string) =>
      parsePushEvent({ id, kind: "turn-status", at: id, state: "running", phase, ...(detail ? { detail } : {}) });
    let chat = applyServerEvent(emptyChat(), status(1, "retrying", "primary")).chat;
    expect(chat.activity).toMatch(/main|principal/i);
    chat = applyServerEvent(chat, status(2, "retrying", "fallback")).chat;
    expect(chat.activity).toMatch(/backup|respaldo/i);
    chat = applyServerEvent(chat, parsePushEvent({ id: 3, kind: "progress", at: 3, tool: "read", detail: "notes.md" })).chat;
    expect(chat.activity).toMatch(/tools|herramientas/i);
    chat = applyServerEvent(chat, status(4, "delivering")).chat;
    expect(chat.activity).toMatch(/writing|escribiendo/i);
    expect(chat.working).toBe(true);
  });

  it("removes a superseded error card when a retry event arrives", () => {
    const errorEvent = parsePushEvent({
      id: 2,
      kind: "error",
      at: 1000,
      code: "timeout",
      message: "The turn failed.",
      retryable: true,
      actions: ["retry", "model"],
      userMessageId: 1,
    });
    const first = applyServerEvent(emptyChat(), errorEvent).chat;
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ kind: "error", userMessageId: 1 });
    const retryEvent = parsePushEvent({
      id: 3,
      kind: "retry",
      at: 2000,
      errorId: 2,
      userMessageId: 1,
    });
    expect(applyServerEvent(first, retryEvent).chat.items).toHaveLength(0);
  });

  it("ignores tool rows already represented by a card and groups consecutive rows into one step", () => {
    const silent = ["clarify", "widget", "view"].map((tool, index) =>
      parsePushEvent({
        id: index + 1,
        kind: "progress",
        at: 1000 + index,
        tool,
        detail: "card",
      }),
    );
    let chat = emptyChat();
    for (const event of silent) {
      chat = applyServerEvent(chat, event).chat;
      expect(chat.items).toHaveLength(0);
      expect(chat.activity).toBeNull();
    }
    const history = chatFromHistoryPage(
      parseHistoryPage({
        messages: [
          { id: 11, kind: "progress", role: "tool", at: "2026-01-10T10:00:00.000Z", tool: "clarify", detail: "Which option?" },
          { id: 12, kind: "progress", role: "tool", at: "2026-01-10T10:00:01.000Z", tool: "widget", detail: "show Options" },
          { id: 13, kind: "progress", role: "tool", at: "2026-01-10T10:00:02.000Z", tool: "view", detail: "show Old" },
        ],
        cursor: 13,
        before: null,
      }),
      emptyChat(),
    );
    expect(history.items).toHaveLength(0);
    const tool = parsePushEvent({
      id: 2,
      kind: "progress",
      at: 2000,
      tool: "read",
      detail: "notes.md",
    });
    const second = applyServerEvent(chat, tool).chat;
    expect(second.activity).toMatch(/tools|herramientas/i);

    const at = new Date(2026, 0, 10, 10, 0).getTime();
    const row = (id: number): TimelineItem => ({
      kind: "tool",
      key: `e-${id}`,
      id,
      tool: "read",
      detail: `file-${id}`,
      at: at + id,
    });
    const rows = buildTimelineRows([row(1), row(2), row(3), user("e-4", "hola", at + 5000), row(5)]);
    const grouped = groupToolRows(rows);
    expect(grouped.find((item) => item.type === "tools")).toMatchObject({
      key: "tools-e-1-e-3",
      tools: [{ id: 1 }, { id: 2 }, { id: 3 }],
    });
    expect(grouped.filter((item) => item.type === "item" && item.item.kind === "tool")).toHaveLength(1);
  });

  it("tracks active subagents from live events and history pages", () => {
    const event = parsePushEvent({
      id: 1,
      kind: "subagents",
      at: 1000,
      active: 2,
      items: [
        { id: "s-1", name: "Researcher" },
        { id: "s-2", name: "Tester" },
      ],
    });
    const live = applyServerEvent(emptyChat(), event).chat;
    expect(live.subagents).toHaveLength(2);
    const cleared = applyServerEvent(live, parsePushEvent({ id: 2, kind: "subagents", active: 0, items: [] })).chat;
    expect(cleared.subagents).toEqual([]);
    const page = parseHistoryPage({
      messages: [],
      cursor: 0,
      before: null,
      subagents: { active: 1, items: [{ id: "s-3", name: "Writer" }] },
    });
    expect(chatFromHistoryPage(page, emptyChat()).subagents).toEqual([{ id: "s-3", name: "Writer" }]);
  });

  it("flags cards that wait for the person", () => {
    const now = Date.now();
    const future = new Date(now + 60_000).toISOString();
    const past = new Date(now - 60_000).toISOString();
    expect(pendingActionCount(emptyChat())).toBe(0);

    const approval = parsePushEvent({
      id: 1,
      kind: "approval",
      requestId: "req-1",
      tool: "browser",
      text: "Open the page",
      expiresAt: future,
    });
    const withApproval = applyServerEvent(emptyChat(), approval).chat;
    expect(pendingActionKinds(withApproval, now)).toEqual(["approval"]);
    const resolved = applyServerEvent(
      withApproval,
      parsePushEvent({ id: 2, kind: "approval-done", requestId: "req-1", side: "user" }),
    ).chat;
    expect(pendingActionKinds(resolved, now)).toEqual([]);
    const expiredApproval = applyServerEvent(
      emptyChat(),
      parsePushEvent({ id: 3, kind: "approval", requestId: "req-2", tool: "shell", expiresAt: past }),
    ).chat;
    expect(pendingActionCount(expiredApproval, now)).toBe(0);

    const question = parsePushEvent({
      id: 4,
      kind: "question",
      text: "Which file?",
      question: "Which file?",
      expiresAt: future,
    });
    const grouped = parsePushEvent({
      kind: "question", id: 14, question: "Where?", questions: [
        { question: "Where?", options: ["Inbox"] }, { question: "When?" },
      ],
    });
    expect(grouped.question?.questions).toEqual([
      { question: "Where?", options: ["Inbox"] }, { question: "When?", options: [] },
    ]);
    expect(grouped.question?.expiresAt).toBeNull();
    const withQuestion = applyServerEvent(emptyChat(), question).chat;
    expect(pendingActionKinds(withQuestion, now)).toEqual(["question"]);
    const answered = applyServerEvent(
      withQuestion,
      parsePushEvent({ id: 4, kind: "question-done", answer: "a.txt" }),
    ).chat;
    expect(pendingActionKinds(answered, now)).toEqual([]);

    const history = chatFromHistoryPage(
      parseHistoryPage({
        messages: [
          { id: 11, kind: "message", role: "assistant", text: "contenido" },
          { id: 12, kind: "user", text: "apruebo" },
          { id: 13, kind: "message", role: "assistant", text: "pendiente" },
        ],
        approvals: [
          { id: 14, requestId: "req-9", tool: "shell", text: "Run tests", expiresAt: future },
        ],
        cursor: 0,
        before: null,
      }),
      emptyChat(),
    );
    expect(history.items).toMatchObject([
      { kind: "assistant", id: 11, text: "contenido" },
      { kind: "user", id: 12, text: "apruebo" },
      { kind: "assistant", id: 13, text: "pendiente" },
    ]);
    expect(pendingActionKinds(history, now)).toEqual(["approval"]);
  });

  it("announces an outage once and keeps retries and profile errors in the timeline", () => {
    const down = parsePushEvent({ id: 1, kind: "notice", code: "model.unavailable", params: { profile: "Daily" } });
    const first = applyServerEvent(emptyChat(), down);
    expect(first.effects.notify?.text).toContain("Daily");
    const retry = parsePushEvent({ id: 2, kind: "notice", code: "routine.retry", params: { job: "digest", attempt: "1", profile: "Night", reason: "rate_limit" } });
    const second = applyServerEvent(first.chat, retry);
    expect(second.effects.notify).toBeUndefined();
    expect(second.chat.items.at(-1)).toMatchObject({ failure: { job: "digest", reason: "rate_limit" }, text: expect.stringMatching(/Night: (Usage limit reached|Límite de uso alcanzado)/) });
    const failed = parsePushEvent({ id: 3, kind: "error", code: "server", profileFailure: true, retryable: true });
    const third = applyServerEvent(second.chat, failed);
    expect(third.effects.notify).toBeUndefined();
    expect(third.chat.items).toHaveLength(3);
    const exhausted = parsePushEvent({ id: 4, kind: "notice", code: "routine.exhausted", params: { job: "digest" } });
    const quiet = parsePushEvent({ id: 5, kind: "error", code: "server", actions: ["model"] });
    const all = [exhausted, quiet].reduce((chat, event) => applyServerEvent(chat, event).chat, second.chat);
    const rows = groupFailureRows(groupToolRows(buildTimelineRows(currentItems(all.items)))).filter((row) => row.type !== "day");
    expect(rows).toMatchObject([
      { type: "failures", failures: [{ id: 2 }, { id: 4 }] },
      { type: "item", item: { kind: "error", id: 5 } },
    ]);
    const own = groupFailureRows(buildTimelineRows(third.chat.items)).filter((row) => row.type !== "day");
    expect(own.at(-1)).toMatchObject({ type: "item", item: { kind: "error" } });
  });

  it("asks for attention on cards that need the person but not on plain replies", () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const approval = parsePushEvent({
      id: 1,
      kind: "approval",
      requestId: "req-1",
      tool: "browser",
      text: "Open the page",
      expiresAt: future,
    });
    const first = applyServerEvent(emptyChat(), approval);
    expect(first.effects.notify).toEqual({ kind: "approval", action: true, text: "Open the page" });
    expect(applyServerEvent(first.chat, approval).effects.notify).toBeUndefined();

    const question = parsePushEvent({ id: 2, kind: "question", text: "Which file?", question: "Which file?" });
    expect(applyServerEvent(emptyChat(), question).effects.notify).toEqual({
      kind: "question",
      action: true,
      text: "Which file?",
    });

    const handoff = parsePushEvent({ id: 3, kind: "handoff", handoffId: "h-1", message: "Take control" });
    expect(applyServerEvent(emptyChat(), handoff).effects.notify).toEqual({
      kind: "handoff",
      action: true,
      text: "Take control",
    });

    const call = parsePushEvent({
      id: 5,
      kind: "call-request",
      callId: "call-1",
      reason: "Needs a decision",
      expiresAt: future,
    });
    expect(applyServerEvent(emptyChat(), call).effects.notify).toEqual({
      kind: "call",
      action: true,
      text: "Needs a decision",
    });

    const reply = applyServerEvent(emptyChat(), parsePushEvent({ id: 6, kind: "message", text: "Listo" }));
    expect(reply.effects.notify).toEqual({ kind: "message", text: "Listo" });

    const view = applyServerEvent(
      emptyChat(),
      parsePushEvent({
        id: 7,
        kind: "view",
        viewId: "v-1",
        title: "Agenda",
        code: "<p>Hoy</p>",
        format: "html",
      }),
    );
    expect(view.chat.items).toMatchObject([
      { kind: "view", id: 7, view: { id: "v-1", title: "Agenda", format: "html" } },
    ]);
    expect(view.effects.notify).toEqual({ kind: "view", text: "Agenda" });

    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({ prefs: { ...prefs, language: "en" } });
    try {
      const untitledView = applyServerEvent(
        emptyChat(),
        parsePushEvent({ id: 8, kind: "view", viewId: "v-2", code: "<p>Hoy</p>", format: "html" }),
      );
      expect(untitledView.effects.notify).toEqual({ kind: "view", text: "Widget" });
    } finally {
      useAppStore.setState({ prefs });
    }
  });

  it("shows legacy routine notices as chat messages in history and live events", () => {
    const page = parseHistoryPage({
      messages: [
        { id: 3, kind: "notice", role: "assistant", text: "All tasks synced", at: "2026-01-10T10:00:00.000Z" },
        { id: 4, kind: "notice", role: "assistant", text: "Approval req-1: tool denied", at: "2026-01-10T10:00:01.000Z" },
        { id: 5, kind: "message", role: "assistant", text: "Respuesta normal", at: "2026-01-10T10:00:02.000Z" },
      ],
      cursor: 5,
      before: 3,
    });
    const history = chatFromHistoryPage(page, emptyChat());
    expect(history.items[0]).toMatchObject({ kind: "assistant", id: 3, notice: false });
    expect(history.items[1]).toMatchObject({ kind: "assistant", id: 4, notice: true });

    const older = parseHistoryPage({
      messages: [
        { id: 1, kind: "notice", role: "assistant", text: "Older routine", at: "2026-01-10T09:00:00.000Z" },
        { id: 2, kind: "message", role: "assistant", text: "Más viejo", at: "2026-01-10T09:00:01.000Z" },
      ],
      cursor: 5,
      before: null,
    });
    expect(prependHistoryPage(history, older).items[0]).toMatchObject({ id: 1, notice: false });

    const routine = applyServerEvent(
      emptyChat(),
      parsePushEvent({ id: 1, kind: "notice", text: "All tasks synced" }),
    );
    expect(routine.chat.items).toMatchObject([
      { kind: "assistant", id: 1, text: "All tasks synced", notice: false },
    ]);
    expect(routine.effects.notify).toEqual({ kind: "notice", text: "All tasks synced" });

    const legacyApproval = applyServerEvent(
      routine.chat,
      parsePushEvent({ id: 3, kind: "notice", text: "Approval req-1: tool denied" }),
    );
    expect(legacyApproval.chat.items.at(-1)).toMatchObject({ id: 3, notice: true });
    const failedTurn = applyServerEvent(
      legacyApproval.chat,
      parsePushEvent({ id: 5, kind: "notice", text: "the turn stopped: provider down" }),
    );
    expect(failedTurn.chat.items.at(-1)).toMatchObject({ kind: "assistant", id: 5, notice: true });
  });
});

it("knows that the session is in a call, live or on opening the app, until that call is saved", () => {
  const call = (id: number, kind: string, callId: string) => parsePushEvent({ id, kind, at: id, callId, durationSeconds: 1, turns: [] });
  let chat = applyServerEvent(emptyChat(), call(1, "call-live", "b")).chat;
  chat = applyServerEvent(chat, call(2, "call", "a")).chat;
  expect(chat.liveCall).toBe("b");
  chat = applyServerEvent(chat, parsePushEvent({ id: 4, kind: "view", at: 4, callId: "b", title: "Menu", code: "" })).chat;
  chat = applyServerEvent(chat, parsePushEvent({ id: 5, kind: "user", at: 5, text: "And water" })).chat;
  expect(chat.items.map((item) => waitsForCall(chat, item))).toEqual([false, false, true]);
  const ended = applyServerEvent(chat, call(6, "call", "b")).chat;
  expect(ended.items.some((item) => waitsForCall(ended, item))).toBe(false);
  expect(buildTimelineRows(ended.items).filter((row) => row.type === "item").map((row) => row.item.id)).toEqual([2, 6, 4, 5]);
  expect(applyServerEvent(chat, call(3, "call", "b")).chat.liveCall).toBeNull();
  expect(chatFromHistoryPage(parseHistoryPage({ messages: [], call: "c" }), emptyChat()).liveCall).toBe("c");
  expect(chatFromHistoryPage(parseHistoryPage({ messages: [] }), chat).liveCall).toBeNull();
});
