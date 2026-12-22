import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatKey, useChatStore } from "../../src/renderer/src/store/chat";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";
import { useAppStore } from "../../src/renderer/src/store/app";

const INSTANCE = "outbox-reconnect";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("outbox after reconnect", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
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

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a text message visibly failed until it can be saved before retry", async () => {
    const manager = await import("../../src/renderer/src/session/manager");
    const store = vi.spyOn(window.localStorage, "setItem").mockImplementationOnce(() => {
      throw new Error("Storage full");
    });
    const id = manager.sendMessage(INSTANCE, "s1", "keep me");
    const pending = () => useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).outbox[0];
    expect(pending()?.state).toBe("failed");
    manager.retryOutbox(INSTANCE, "s1", id);
    expect(pending()?.state).toBe("queued");
    expect(window.localStorage.getItem("kou.outbox.v1")).toContain(id);
    store.mockRestore();
  });

  it("sends items queued while offline as soon as the next poll succeeds without events", async () => {
    let polls = 0;
    const sent: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/sessions") {
        return jsonResponse({
          sessions: [
            { id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 },
          ],
        });
      }
      if (url.pathname === "/history") {
        return jsonResponse({ messages: [], cursor: 0, epoch: "e1" });
      }
      if (url.pathname === "/pending") {
        polls += 1;
        if (polls === 1) throw new TypeError("Network error");
        if (polls === 2) return jsonResponse({ cursor: 0, epoch: "e1", events: [] });
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (url.pathname === "/message") {
        sent.push(String((init?.body as string | undefined) ?? ""));
        return jsonResponse({}, 202);
      }
      return jsonResponse({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const manager = await import("../../src/renderer/src/session/manager");
    await manager.startSession(INSTANCE);
    await until(() => useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).status === "offline");

    manager.sendMessage(INSTANCE, "s1", "audio en cola");
    expect(useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).outbox).toHaveLength(1);
    expect(sent).toHaveLength(0);

    await until(() => sent.length === 1);
    expect(sent[0]).toContain("audio en cola");
    expect(useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).outbox).toHaveLength(0);
    expect(useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).status).toBe("ready");
    manager.stopSession(INSTANCE);
  });
});
