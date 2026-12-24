import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KouApi } from "../../src/renderer/src/api/client";
import { parsePushEvent, parseRoutine, parseSessionList } from "../../src/renderer/src/api/models";
import {
  normalizeSessionName,
  routineSessionName,
  sessionErrorKey,
  validateSessionName,
} from "../../src/renderer/src/lib/sessions";
import {
  applyServerEvents,
  chatKey,
  emptyChat,
  groupEventsBySession,
} from "../../src/renderer/src/store/chat";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

function api() {
  return new KouApi({ baseUrl: "http://127.0.0.1:8788", token: "device-token" });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sessions API client", () => {
  it("lists sessions and drops entries without an id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        sessions: [
          {
            id: "s-1",
            name: "Kou",
            default: true,
            createdAt: "2026-01-01T00:00:00.000Z",
            lastAt: 1_700_000_000_000,
          },
          { id: "", name: "Broken", default: false },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const list = await api().listSessions();
    expect(list).toEqual([
      {
        id: "s-1",
        name: "Kou",
        default: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastAt: "2023-11-14T22:13:20.000Z",
      },
    ]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/sessions");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer device-token");
  });

  it("creates, renames and deletes sessions with the expected bodies", async () => {
    const session = {
      id: "s-2",
      name: "Trabajo",
      default: false,
      createdAt: "2026-01-02T00:00:00.000Z",
      lastAt: "2026-01-02T00:00:00.000Z",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ session }, 201))
      .mockResolvedValueOnce(jsonResponse({ session: { ...session, name: "Estudio" } }))
      .mockResolvedValueOnce(jsonResponse({ deleted: "s-1", defaultId: "s-2" }));
    vi.stubGlobal("fetch", fetchMock);

    const created = await api().createSession("Trabajo");
    expect(created).toEqual(session);
    const [createUrl, createInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(createUrl).toBe("http://127.0.0.1:8788/sessions");
    expect(JSON.parse(String(createInit.body))).toEqual({ name: "Trabajo" });

    await api().renameSession("s-2", "Estudio");
    const [renameUrl, renameInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(renameUrl).toBe("http://127.0.0.1:8788/sessions/rename");
    expect(JSON.parse(String(renameInit.body))).toEqual({ id: "s-2", name: "Estudio" });

    const deleted = await api().deleteSession("s-1");
    expect(deleted).toEqual({ deleted: "s-1", defaultId: "s-2" });
    const [deleteUrl, deleteInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(deleteUrl).toBe("http://127.0.0.1:8788/sessions/delete");
    expect(JSON.parse(String(deleteInit.body))).toEqual({ id: "s-1" });
  });

  it("surfaces the server error code and targets a session in send, retry, history and call URLs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ error: "duplicate_name" }, 409)),
    );
    const failure = await api()
      .createSession("Kou")
      .catch((error: unknown) => error);
    expect(sessionErrorKey(failure)).toBe("sessions.errorDuplicate");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 202))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 202))
      .mockResolvedValueOnce(
        jsonResponse({ messages: [], approvals: [], questions: [], cursor: 0, epoch: null, before: null }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 202));
    vi.stubGlobal("fetch", fetchMock);

    await api().send("hola", undefined, undefined, "s-2");
    const [sendUrl, sendInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(sendUrl).toBe("http://127.0.0.1:8788/message");
    expect(JSON.parse(String(sendInit.body))).toEqual({ text: "hola", sessionId: "s-2" });

    await api().retry(7, "s-2");
    const [, retryInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(retryInit.body))).toEqual({ userMessageId: 7, sessionId: "s-2" });

    await api().history({ limit: 50, sessionId: "s-2" });
    const [historyUrl] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(new URL(historyUrl).searchParams.get("sessionId")).toBe("s-2");

    await api().send("sin sesion");
    const [, defaultSendInit] = fetchMock.mock.calls[3] as [string, RequestInit];
    expect(JSON.parse(String(defaultSendInit.body))).toEqual({ text: "sin sesion" });

    const live = new URL(api().callLiveUrl({ id: "call-1", sessionId: "s-2" }));
    expect(live.searchParams.get("sessionId")).toBe("s-2");
  });
});

describe("session helpers", () => {
  it("normalizes names and maps server error codes to friendly messages", () => {
    expect(normalizeSessionName("  Mi   sesión  ")).toBe("Mi sesión");
    expect(validateSessionName("   ")).toBe("sessions.errorEmpty");
    expect(validateSessionName("x".repeat(61))).toBe("sessions.errorTooLong");
    expect(validateSessionName("  Kou  ")).toBeNull();
    expect(sessionErrorKey(new Error("duplicate_name"))).toBe("sessions.errorDuplicate");
    expect(sessionErrorKey(new Error("last_session"))).toBe("sessions.errorLast");
    expect(sessionErrorKey(new Error("not_found"))).toBe("sessions.errorNotFound");
    expect(sessionErrorKey(new Error("boom"))).toBe("common.error");
    expect(sessionErrorKey("nope")).toBe("common.error");
  });

  it("distinguishes system routines from missing sessions", () => {
    const sessions = parseSessionList({
      sessions: [
        { id: "s-1", name: "Kou", default: true },
        { id: "s-2", name: "Trabajo" },
      ],
    });
    expect(routineSessionName({ sessionId: "s-2" }, sessions, "System", "Unassigned")).toBe("Trabajo");
    expect(routineSessionName({ sessionId: "gone" }, sessions, "System", "Unassigned")).toBe("Unassigned");
    expect(routineSessionName({ system: true, sessionId: "s-2" }, sessions, "System", "Unassigned")).toBe("System");
    expect(parseRoutine({ name: "daily", sessionId: " s-2 " }).sessionId).toBe("s-2");
    expect(parseRoutine({ name: "mail", eventIntervalMs: 30000 }).eventIntervalMs).toBe(30000);
  });
});

describe("sessions store", () => {
  beforeEach(() => {
    useSessionsStore.setState({ byInstance: {}, unread: {} });
  });

  it("selects the default session, preserves a valid active one and ignores unknown ones", () => {
    const store = useSessionsStore.getState();
    const list = [
      { id: "s-1", name: "Trabajo", default: false, createdAt: "", lastAt: "" },
      { id: "s-2", name: "Kou", default: true, createdAt: "", lastAt: "" },
    ];
    store.setSessions("inst", list);
    expect(useSessionsStore.getState().byInstance.inst).toMatchObject({
      activeId: "s-2",
      status: "ready",
      error: null,
    });

    store.setActiveSession("inst", "s-1");
    expect(useSessionsStore.getState().byInstance.inst?.activeId).toBe("s-1");
    store.setActiveSession("inst", "missing");
    expect(useSessionsStore.getState().byInstance.inst?.activeId).toBe("s-1");

    store.setSessions("inst", list.filter((session) => session.id !== "s-1"));
    expect(useSessionsStore.getState().byInstance.inst?.activeId).toBe("s-2");
  });

  it("tracks per-session unread counts and clears only the removed instance", () => {
    const store = useSessionsStore.getState();
    store.markUnread(chatKey("inst", "s-1"), 2);
    store.markUnread(chatKey("inst", "s-2"));
    store.markUnread(chatKey("other", "s-1"));
    expect(useSessionsStore.getState().unread).toEqual({
      "inst:s-1": 2,
      "inst:s-2": 1,
      "other:s-1": 1,
    });
    store.clearUnread(chatKey("inst", "s-1"));
    expect(useSessionsStore.getState().unread["inst:s-1"]).toBeUndefined();
    expect(useSessionsStore.getState().unread["inst:s-2"]).toBe(1);

    store.setSessions("inst", []);
    store.setSessions("other", []);
    store.removeInstance("inst");
    expect(useSessionsStore.getState().byInstance.inst).toBeUndefined();
    expect(useSessionsStore.getState().byInstance.other).toBeDefined();
    expect(useSessionsStore.getState().unread).toEqual({ "other:s-1": 1 });
  });
});

describe("session event routing", () => {
  it("groups events by sessionId and sends untagged events to the default session", () => {
    const events = [
      parsePushEvent({ id: 1, kind: "message", at: 1000, text: "hola A", sessionId: "s-a" }),
      parsePushEvent({ id: 2, kind: "message", at: 2000, text: "hola default" }),
      parsePushEvent({ id: 3, kind: "turn-status", at: 3000, state: "started", sessionId: "s-b" }),
    ];
    expect(events[0]?.sessionId).toBe("s-a");
    expect(events[1]?.sessionId).toBe("");

    const groups = groupEventsBySession(events, "s-default");
    expect([...groups.keys()].sort()).toEqual(["s-a", "s-b", "s-default"]);
    expect(groups.get("s-a")?.map((event) => event.id)).toEqual([1]);
    expect(groups.get("s-default")?.map((event) => event.id)).toEqual([2]);
    expect(groups.get("s-b")?.map((event) => event.id)).toEqual([3]);

    const chats = {
      "s-a": emptyChat(),
      "s-b": emptyChat(),
      "s-default": emptyChat(),
    };
    for (const [sessionId, group] of groups) {
      chats[sessionId as keyof typeof chats] = applyServerEvents(
        chats[sessionId as keyof typeof chats],
        group,
      ).chat;
    }
    expect(chats["s-a"].items.map((item) => item.key)).toEqual(["e-1"]);
    expect(chats["s-b"].items).toEqual([]);
    expect(chats["s-b"].working).toBe(true);
    expect(chats["s-default"].items.map((item) => item.key)).toEqual(["e-2"]);
    expect(chats["s-a"].working).toBe(false);
    expect(chats["s-default"].working).toBe(false);
  });
});
