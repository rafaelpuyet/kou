import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KouApi } from "../../src/renderer/src/api/client";
import {
  useChatStore,
} from "../../src/renderer/src/store/chat";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

function _api() {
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

describe("session list refresh from push events", () => {
  const INSTANCE = "sessions-refresh";
  let notificationsShow: ReturnType<typeof vi.fn>;

  async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  beforeEach(() => {
    const store = new Map<string, string>();
    notificationsShow = vi.fn(async () => undefined);
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
      kou: {
        instances: { token: async () => "device-token" },
        deviceKey: { publicKey: async () => Promise.reject(new Error("no key")) },
        notifications: { show: notificationsShow, clear: async () => undefined },
      },
    };
    useAppStore.setState({
      instances: [
        { id: INSTANCE, name: "Local", baseUrl: "http://127.0.0.1:8788", mode: "local", createdAt: 1 },
      ],
      activeId: INSTANCE,
    });
    useSessionsStore.setState({ byInstance: {}, unread: {} });
    useChatStore.setState({ chats: {} });
  });

  function _bridge() {
    return (
      globalThis as unknown as {
        window: {
          kou: {
            instances: { token: () => Promise<string> };
            deviceKey: { publicKey: () => Promise<string> };
            notifications: { show: ReturnType<typeof vi.fn> };
          };
        };
      }
    ).window.kou;
  }

  it("reads the chat on screen for every device and clears one read elsewhere", async () => {
    vi.stubGlobal("document", { hasFocus: () => true, hidden: false, querySelector: () => null });
    useAppStore.setState({ screen: "app", view: "chat" });
    const reads: unknown[] = [];
    const message = (id: number, sessionId: string) => ({ id, kind: "message", at: id, sessionId, text: "Hi" });
    const batches = [
      { cursor: 2, events: [message(1, "s1"), message(2, "s2")] },
      { cursor: 5, events: [message(3, "s2"), { id: 4, kind: "read", at: 4, sessionId: "s2", through: 3 }, message(5, "s2")] },
    ];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      switch (new URL(input).pathname) {
        case "/sessions":
          return jsonResponse({ sessions: [
            { id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 },
            { id: "s2", name: "Work", default: false, createdAt: 1, lastAt: 1, unread: 4 },
          ] });
        case "/history":
          return jsonResponse({ messages: [], cursor: 0, epoch: "e1" });
        case "/sessions/read":
          reads.push(JSON.parse(String(init.body)));
          return jsonResponse({ unread: 0 });
        case "/pending": {
          const next = batches.shift();
          if (next) return jsonResponse({ ...next, epoch: "e1" });
          return new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
        }
        default:
          return jsonResponse({});
      }
    });
    const manager = await import("../../src/renderer/src/session/manager");
    void manager.startSession(INSTANCE);
    try {
      await until(() => batches.length === 0 && useSessionsStore.getState().unread[`${INSTANCE}:s2`] === 1);
      expect(useSessionsStore.getState().unread).toEqual({ [`${INSTANCE}:s2`]: 1 });
      expect(reads).toContainEqual({ id: "s1", through: 2 });
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it.each([true, false])("sounds once per focused reply and new approval with notifications %s", async (enabled) => {
    const sound = await import("../../src/renderer/src/lib/sound");
    const reply = vi.spyOn(sound, "playNotificationChime");
    const action = vi.spyOn(sound, "playActionChime");
    vi.stubGlobal("document", { hasFocus: () => true, hidden: false, querySelector: () => null });
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      screen: "app",
      view: "chat",
      toasts: [],
      prefs: { ...prefs, notifications: enabled },
    });
    const approval = { id: 2, kind: "approval", at: 2, requestId: "a", text: "Allow?", tool: "example" };
    let polls = 0;
    vi.stubGlobal("fetch", async (input: string) => {
      switch (new URL(input).pathname) {
        case "/sessions":
          return jsonResponse({ sessions: [{ id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 }] });
        case "/history":
          return jsonResponse({ messages: [], cursor: 0, epoch: "e1" });
        case "/pending":
          if (++polls > 1) return new Promise(() => {});
          return jsonResponse({ cursor: 3, epoch: "e1", events: [
            { id: 1, kind: "message", at: 1, text: "Ready" }, approval, { ...approval, id: 3 },
          ] });
        default:
          return jsonResponse({}, 404);
      }
    });
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      await until(() => polls === 2);
      expect(reply).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(action).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(notificationsShow).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(useAppStore.getState().toasts).toEqual([]);
      expect(useSessionsStore.getState().unread).toEqual({});
    } finally {
      manager.stopSession(INSTANCE);
      useAppStore.setState({ prefs });
      vi.restoreAllMocks();
    }
  });

  it("reloads the session list when the server announces a session change", async () => {
    let sessionFetches = 0;
    let polls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/sessions") {
        sessionFetches += 1;
        return jsonResponse({
          sessions:
            sessionFetches === 1
              ? [{ id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 }]
              : [
                  { id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 },
                  { id: "s2", name: "Viajes", default: false, createdAt: 2, lastAt: 2 },
                ],
        });
      }
      if (url.pathname === "/history") return jsonResponse({ messages: [], cursor: 0, epoch: "e1" });
      if (url.pathname === "/pending") {
        polls += 1;
        if (polls === 1) {
          return jsonResponse({
            cursor: 1,
            epoch: "e1",
            events: [{ id: 1, kind: "sessions-changed", at: 1000 }],
          });
        }
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const manager = await import("../../src/renderer/src/session/manager");
    await manager.startSession(INSTANCE);
    await until(() => (useSessionsStore.getState().byInstance[INSTANCE]?.list.length ?? 0) === 2);
    expect(useSessionsStore.getState().byInstance[INSTANCE]?.list.map((session) => session.name)).toEqual([
      "Kou",
      "Viajes",
    ]);
    expect(sessionFetches).toBe(2);
    manager.stopSession(INSTANCE);
  });



  it("notifies a view in another session, marks it unread and falls back to the localized title", async () => {
    const sound = await import("../../src/renderer/src/lib/sound");
    const reply = vi.spyOn(sound, "playNotificationChime");
    vi.stubGlobal("document", { hasFocus: () => false, hidden: true, querySelector: () => null });
    const prefs = useAppStore.getState().prefs;
    useAppStore.setState({
      screen: "app",
      view: "chat",
      unread: {},
      prefs: { ...prefs, notifications: true, language: "en" },
    });
    let polls = 0;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === "/sessions") {
        return Promise.resolve(
          jsonResponse({
            sessions: [
              { id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 },
              { id: "s2", name: "Casa", default: false, createdAt: 2, lastAt: 2 },
            ],
          }),
        );
      }
      if (path === "/history") {
        return Promise.resolve(jsonResponse({ messages: [], cursor: 0, epoch: "e1" }));
      }
      if (path === "/pending") {
        polls += 1;
        if (polls === 1) {
          return Promise.resolve(
            jsonResponse({
              cursor: 2,
              epoch: "e1",
              events: [
                {
                  id: 1,
                  kind: "view",
                  at: 1,
                  sessionId: "s2",
                  viewId: "v-1",
                  title: "",
                  code: "<p>Hola</p>",
                  format: "html",
                },
              ],
            }),
          );
        }
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      await until(() => (useSessionsStore.getState().unread[`${INSTANCE}:s2`] ?? 0) === 1);
      expect(reply).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().unread[INSTANCE]).toBe(1);
      expect(notificationsShow).toHaveBeenCalledWith({
        title: "Local",
        body: "Widget",
        instanceId: INSTANCE,
        sessionId: "s2",
      });
    } finally {
      manager.stopSession(INSTANCE);
      useAppStore.setState({ prefs, unread: {} });
      vi.restoreAllMocks();
    }
  });

});
