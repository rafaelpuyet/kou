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
        notifications: { show: notificationsShow },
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
});
