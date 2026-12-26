import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KouApi } from "../../src/renderer/src/api/client";
import {
  chatKey,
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

  function bridge() {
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

  it("shares one runtime and loop across concurrent start calls", async () => {
    let releaseToken: ((token: string) => void) | undefined;
    const token = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseToken = resolve;
        }),
    );
    bridge().instances = { token };
    let sessionFetches = 0;
    let pendingFetches = 0;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === "/sessions") {
        sessionFetches += 1;
        return Promise.resolve(
          jsonResponse({
            sessions: [{ id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 }],
          }),
        );
      }
      if (path === "/history") {
        return Promise.resolve(jsonResponse({ messages: [], cursor: 0, epoch: "e1" }));
      }
      if (path === "/pending") {
        pendingFetches += 1;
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
      const first = manager.startSession(INSTANCE);
      const second = manager.startSession(INSTANCE);
      expect(token).toHaveBeenCalledTimes(1);
      releaseToken?.("device-token");
      await Promise.all([first, second]);
      await until(() => pendingFetches === 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sessionFetches).toBe(1);
      expect(pendingFetches).toBe(1);
      expect(manager.isSessionRunning(INSTANCE)).toBe(true);
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("opens a new session even when the server announces it before its list arrives", async () => {
    const kou = { id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 };
    const created = { id: "s2", name: "Trips", default: false, createdAt: 2, lastAt: 2 };
    const answers: Array<() => void> = [];
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(jsonResponse({ session: created }, 201));
      if (new URL(input).pathname !== "/sessions") {
        return Promise.resolve(jsonResponse({ messages: [], cursor: 0, epoch: "e1" }));
      }
      return new Promise<Response>((resolve) => {
        answers.push(() => resolve(jsonResponse({ sessions: [kou, created] })));
      });
    });
    const manager = await import("../../src/renderer/src/session/manager");
    useSessionsStore.getState().setSessions(INSTANCE, [{ ...kou, createdAt: "", lastAt: "" }]);

    const creating = manager.createSession(INSTANCE, "Trips");
    await until(() => answers.length === 1);
    const announced = manager.refreshSessions(INSTANCE);
    await until(() => answers.length === 2);
    answers[0]?.();
    await creating;
    answers[1]?.();
    await announced;
    expect(useSessionsStore.getState().byInstance[INSTANCE]?.activeId).toBe("s2");
  });

  it("does not create a runtime when stopped during an in-flight start", async () => {
    let releaseToken: ((token: string) => void) | undefined;
    const token = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseToken = resolve;
        }),
    );
    bridge().instances = { token };
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      const start = manager.startSession(INSTANCE);
      expect(token).toHaveBeenCalledTimes(1);
      manager.stopSession(INSTANCE);
      releaseToken?.("device-token");
      await start;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(manager.isSessionRunning(INSTANCE)).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("rejects a pending view prompt when the session stops or its item is discarded", async () => {
    const manager = await import("../../src/renderer/src/session/manager");
    const sendResolvers: Array<(response: Response) => void> = [];
    const installFetch = () => {
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === "/sessions") {
          return Promise.resolve(
            jsonResponse({
              sessions: [{ id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 }],
            }),
          );
        }
        if (path === "/history") {
          return Promise.resolve(jsonResponse({ messages: [], cursor: 0, epoch: "e1" }));
        }
        if (path === "/pending") {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        if (path === "/message") {
          return new Promise<Response>((resolve) => {
            sendResolvers.push(resolve);
          });
        }
        return Promise.resolve(jsonResponse({}, 404));
      });
    };

    try {
      installFetch();
      await manager.startSession(INSTANCE);
      const stopped = manager.sendPrompt(INSTANCE, "s1", "Open tasks");
      await until(() => sendResolvers.length === 1);
      manager.stopSession(INSTANCE);
      await expect(stopped).rejects.toThrow("The session was stopped.");
      sendResolvers[0]?.(jsonResponse({}, 202));
      await new Promise((resolve) => setTimeout(resolve, 10));

      useChatStore.setState({ chats: {} });
      useSessionsStore.setState({ byInstance: {}, unread: {} });
      installFetch();
      await manager.startSession(INSTANCE);
      const discarded = manager.sendPrompt(INSTANCE, "s1", "Open tasks");
      await until(() => sendResolvers.length === 2);
      const localId = useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).outbox[0]?.localId;
      expect(localId).toBeTruthy();
      manager.discardOutbox(INSTANCE, "s1", localId ?? "");
      await expect(discarded).rejects.toThrow("The message was discarded.");
      expect(useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).outbox).toEqual([]);
      sendResolvers[1]?.(jsonResponse({}, 202));
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("keeps a retryable prompt queued until discarded and then rejects it", async () => {
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === "/sessions") {
        return Promise.resolve(
          jsonResponse({
            sessions: [{ id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 }],
          }),
        );
      }
      if (path === "/history") {
        return Promise.resolve(jsonResponse({ messages: [], cursor: 0, epoch: "e1" }));
      }
      if (path === "/pending") {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (path === "/message") {
        return Promise.resolve(jsonResponse({ error: "temporary" }, 503));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      const prompt = manager.sendPrompt(INSTANCE, "s1", "Retry me");
      await until(
        () => useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).outbox[0]?.state === "queued",
      );
      const localId = useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).outbox[0]?.localId;
      manager.discardOutbox(INSTANCE, "s1", localId ?? "");
      await expect(prompt).rejects.toThrow("The message was discarded.");
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("delivers other sessions' events after one history reloads, without repeating seen ones", async () => {
    vi.stubGlobal("document", { hasFocus: () => false, hidden: false, querySelector: () => null });
    const events: Array<{ id: number; kind: string; sessionId: string; text: string; at: number }> = [];
    let offline = false;
    let sessions = ["s1", "s2", "s3"];
    const polled: number[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      const cursor = events.at(-1)?.id ?? 0;
      switch (url.pathname) {
        case "/sessions":
          return jsonResponse({
            sessions: sessions.map((id) => ({ id, name: id, default: id === "s1", createdAt: 1, lastAt: 1 })),
          });
        case "/sessions/delete":
          sessions = ["s1", "s2"];
          return jsonResponse({ deleted: "s3", defaultId: "s1" });
        case "/history": {
          const messages = events.filter((event) => event.sessionId === url.searchParams.get("sessionId"));
          return jsonResponse({ messages, cursor, epoch: "e1" });
        }
        case "/pending": {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (offline) throw new TypeError("Network error");
          const since = Number(url.searchParams.get("since"));
          const fresh = events.filter((event) => event.id > since);
          polled.push(...fresh.map((event) => event.id));
          return jsonResponse({ cursor: fresh.at(-1)?.id ?? since, epoch: "e1", events: fresh });
        }
        default:
          return jsonResponse({}, 404);
      }
    });
    const chat = (id: string) => useChatStore.getState().getChat(chatKey(INSTANCE, id));
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      offline = true;
      await until(() => chat("s1").status === "offline");
      events.push(
        { id: 1, kind: "message", sessionId: "s2", text: "for s2", at: 1 },
        { id: 2, kind: "message", sessionId: "s1", text: "for s1", at: 2 },
      );
      await manager.reloadHistory(INSTANCE, "s1");
      offline = false;
      await until(() => polled.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(polled).toEqual([1, 2]);
      expect(chat("s1").items).toHaveLength(1);
      expect(chat("s2").items).toMatchObject([{ text: "for s2" }]);
      expect(useSessionsStore.getState().unread).toEqual({ [chatKey(INSTANCE, "s2")]: 1 });
      expect(notificationsShow.mock.calls.map(([notice]) => notice.sessionId)).toEqual(["s2"]);

      manager.selectSession(INSTANCE, "s2");
      await manager.deleteSession(INSTANCE, "s3");
      expect(useSessionsStore.getState().byInstance[INSTANCE]?.activeId).toBe("s2");
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("closes an approval that no longer exists without showing it as allowed", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      switch (new URL(input).pathname) {
        case "/sessions":
          return jsonResponse({ sessions: [{ id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 }] });
        case "/history":
          return jsonResponse({
            messages: [],
            approvals: [{ id: 1, requestId: "r1", text: "Run?", options: [{ id: "once", text: "Allow" }], expiresAt: Date.now() + 60_000 }],
            cursor: 1,
            epoch: "e1",
          });
        case "/answer":
          return jsonResponse({ error: "that approval no longer exists", code: "approval_not_found" }, 404);
        default:
          return new Promise<Response>(() => {});
      }
    });
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      await manager.answerApproval(INSTANCE, "s1", "r1", "once");
      const [approval] = useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).approvals;
      expect(approval).toMatchObject({ expired: true, resolving: false, error: "This approval no longer exists." });
      expect(approval?.resolvedSide ?? null).toBeNull();
    } finally {
      manager.stopSession(INSTANCE);
    }
  });
});
