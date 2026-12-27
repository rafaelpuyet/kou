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
        notifications: { show: async () => undefined, clear: async () => undefined },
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
    const waits: (string | null)[] = [];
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
        waits.push(url.searchParams.get("wait"));
        if (polls <= 2) throw new TypeError("Network error");
        if (polls === 3) return jsonResponse({ cursor: 0, epoch: "e1", events: [] });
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
    // The first answer after an outage never waits for news, so "offline" clears at once.
    expect(waits[2] ?? "0").toBe("0");
    manager.stopSession(INSTANCE);
  });

  /** Two sessions; polls answer at once while there are unseen events, and fail while offline. */
  function fakeServer(history: Record<string, unknown[]> = {}) {
    const server = { offline: false, polls: 0, failedHistories: 0, sent: [] as string[] };
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (server.offline) throw new TypeError("Network error");
      const url = new URL(input);
      switch (url.pathname) {
        case "/sessions":
          return jsonResponse({
            sessions: ["s1", "s2"].map((id) => ({ id, name: id, default: id === "s1", createdAt: 1, lastAt: 1 })),
          });
        case "/history":
          if (server.failedHistories > 0) {
            server.failedHistories -= 1;
            return jsonResponse({}, 500);
          }
          return jsonResponse({ messages: history[url.searchParams.get("sessionId") ?? ""] ?? [], cursor: 9, epoch: "e1" });
        case "/pending":
          server.polls += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (server.offline) throw new TypeError("Network error");
          return jsonResponse({ cursor: 9, epoch: "e1", events: [] });
        case "/message": {
          const body = JSON.parse(String(init?.body)) as { text: string };
          server.sent.push(body.text);
          return body.text === "rejected" ? jsonResponse({ error: "too long" }, 413) : jsonResponse({}, 202);
        }
        default:
          return jsonResponse({}, 404);
      }
    });
    return server;
  }

  const chat = (sessionId: string) => useChatStore.getState().getChat(chatKey(INSTANCE, sessionId));
  const queued = (id: string, text: string, createdAt: number) => ({ localId: id.repeat(32), text, createdAt, state: "queued" });

  it("sends queued messages of sessions that are not open, once and in order", async () => {
    const server = fakeServer();
    window.localStorage.setItem(
      "kou.outbox.v1",
      JSON.stringify({ [chatKey(INSTANCE, "s2")]: [queued("a", "first", 1), queued("b", "second", 2)] }),
    );
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      await until(() => server.sent.length === 2);
      server.offline = true;
      await until(() => chat("s1").status === "offline");
      manager.sendMessage(INSTANCE, "s1", "third");
      manager.selectSession(INSTANCE, "s2");
      server.offline = false;
      await until(() => server.sent.length === 3);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(server.sent).toEqual(["first", "second", "third"]);
      expect(chat("s1").status).toBe("ready");
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("hides a brief cut and loads on its own a chat first opened without connection", async () => {
    const server = fakeServer({ s2: [{ id: 1, kind: "user", role: "user", text: "hello" }] });
    const manager = await import("../../src/renderer/src/session/manager");
    const seen: string[] = [];
    const stopWatching = useChatStore.subscribe(() => seen.push(chat("s1").status));
    try {
      await manager.startSession(INSTANCE);
      await until(() => server.polls > 0);
      server.offline = true;
      await new Promise((resolve) => setTimeout(resolve, 100));
      server.offline = false;
      const before = server.polls;
      await until(() => server.polls > before);
      expect(seen).not.toContain("offline");

      server.offline = true;
      await until(() => chat("s1").status === "offline");
      manager.selectSession(INSTANCE, "s2");
      await until(() => chat("s2").status === "offline");
      server.failedHistories = 1;
      server.offline = false;
      await until(() => chat("s2").status === "ready", 8000);
      expect(chat("s2").items).toHaveLength(1);
      expect(chat("s1").status).toBe("ready");
    } finally {
      stopWatching();
      manager.stopSession(INSTANCE);
    }
  }, 15_000);

  it("keeps a rejected message after a restart and shows a received one only once", async () => {
    fakeServer({ s1: [{ id: 1, kind: "user", role: "user", text: "received", uploadId: "c".repeat(32) }] });
    window.localStorage.setItem(
      "kou.outbox.v1",
      JSON.stringify({ [chatKey(INSTANCE, "s1")]: [queued("c", "received", 1), queued("d", "rejected", 2)] }),
    );
    const manager = await import("../../src/renderer/src/session/manager");
    const bubbles = () => chat("s1").items.map((item) => item.kind === "user" && [item.text, item.state]);
    try {
      await manager.startSession(INSTANCE);
      await until(() => chat("s1").outbox[0]?.state === "failed");
      manager.stopSession(INSTANCE);
      await manager.startSession(INSTANCE);
      expect(bubbles()).toEqual([["received", undefined], ["rejected", "failed"]]);
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("returns to the same chat after linking again a device the server no longer accepted", async () => {
    let token = "revoked";
    const authorized = (init?: RequestInit) => new Headers(init?.headers).get("authorization") === "Bearer renewed";
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (!authorized(init)) return jsonResponse({ error: "unauthorized" }, 401);
      const { pathname } = new URL(input);
      if (pathname === "/sessions") return jsonResponse({ sessions: [{ id: "s1", name: "Kou", default: true, createdAt: 1, lastAt: 1 }] });
      if (pathname === "/history") return jsonResponse({ messages: [], cursor: 0, epoch: "e1" });
      if (pathname !== "/pending") return jsonResponse({}, 404);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({ cursor: 0, epoch: "e1", events: [] });
    });
    const { instances } = useAppStore.getState();
    const [record] = instances;
    Object.assign(window.kou.instances, {
      token: async () => token,
      add: async () => {
        token = "renewed";
        return record;
      },
      list: async () => ({ instances, activeId: INSTANCE }),
    });
    const status = () => useSessionsStore.getState().byInstance[INSTANCE]?.status;
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      expect(status()).toBe("unpaired");
      await useAppStore.getState().addInstance({ name: "Local", baseUrl: "http://127.0.0.1:8788", mode: "local", token: "renewed" });
      await manager.startSession(INSTANCE);
      expect(status()).toBe("ready");
      expect(useChatStore.getState().getChat(chatKey(INSTANCE, "s1")).status).toBe("ready");
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("connects without upload storage and keeps drafts of instances that are not loaded", async () => {
    fakeServer();
    vi.stubGlobal("indexedDB", { open: () => { throw new Error("Storage unavailable"); } });
    const [local] = useAppStore.getState().instances;
    if (local) useAppStore.setState({ instances: [local, { ...local, id: "remote" }] });
    window.localStorage.setItem("kou.drafts.v1", JSON.stringify({ "remote:s1": "unsent", "removed:s1": "old" }));
    const manager = await import("../../src/renderer/src/session/manager");
    try {
      await manager.startSession(INSTANCE);
      expect(chat("s1").status).toBe("ready");
      manager.setDraftText(INSTANCE, "s1", "hello");
      expect(JSON.parse(window.localStorage.getItem("kou.drafts.v1") ?? "")).toEqual({
        "remote:s1": "unsent",
        [chatKey(INSTANCE, "s1")]: "hello",
      });
    } finally {
      manager.stopSession(INSTANCE);
    }
  });

  it("catches up with sessions created, renamed, read and deleted elsewhere, even if the list fails at first", async () => {
    const session = (id: string, name: string, unread?: number) => ({ id, name, default: id === "s1", createdAt: 1, lastAt: 1, ...(unread === undefined ? {} : { unread }) });
    let sessions = [session("s1", "Kou"), session("s2", "Casa"), session("s3", "Viajes", 2)];
    let offline = false;
    let listFailures = 0;
    let pending: { cursor: number; epoch: string; reset?: boolean; events: unknown[] } | null = null;
    vi.stubGlobal("fetch", async (input: string) => {
      if (offline) throw new TypeError("Network error");
      const url = new URL(input);
      if (url.pathname === "/sessions") return listFailures-- > 0 ? jsonResponse({}, 500) : jsonResponse({ sessions });
      if (url.pathname === "/history") return jsonResponse({ messages: [], cursor: 5, epoch: "e1" });
      if (url.pathname !== "/pending") return jsonResponse({}, 404);
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (offline) throw new TypeError("Network error");
      const answer = pending ?? { cursor: 5, epoch: "e1", events: [] };
      pending = null;
      return jsonResponse(answer);
    });
    const manager = await import("../../src/renderer/src/session/manager");
    const { persistDrafts } = await import("../../src/renderer/src/session/state");
    const store = () => useSessionsStore.getState();
    const names = () => store().byInstance[INSTANCE]?.list.map((item) => item.name);
    const status = () => store().byInstance[INSTANCE]?.status;
    try {
      await manager.startSession(INSTANCE);
      manager.selectSession(INSTANCE, "s2");
      await until(() => chat("s2").status === "ready");
      useChatStore.getState().updateChat(chatKey(INSTANCE, "s2"), (current) => ({ ...current, draftText: "borrador" }));
      persistDrafts();
      expect(window.localStorage.getItem("kou.drafts.v1")).toContain("borrador");

      offline = true;
      await until(() => status() === "offline");
      sessions = [session("s1", "Kou"), session("s3", "Viaje a Lima", 0), session("s4", "Nueva", 1)];
      listFailures = 1;
      offline = false;
      await until(() => names()?.join() === "Kou,Viaje a Lima,Nueva", 8000);
      expect(store().byInstance[INSTANCE]?.activeId).toBe("s1");
      expect([store().unread[chatKey(INSTANCE, "s3")], store().unread[chatKey(INSTANCE, "s4")]]).toEqual([undefined, 1]);
      expect(Object.keys(useChatStore.getState().chats)).not.toContain(chatKey(INSTANCE, "s2"));
      expect(window.localStorage.getItem("kou.drafts.v1")).not.toContain("borrador");

      sessions = [...sessions, session("s5", "Desde el móvil")];
      pending = { cursor: 6, epoch: "e1", events: [{ id: 6, kind: "message", at: 2, sessionId: "s5", text: "hola" }] };
      await until(() => names()?.includes("Desde el móvil") === true);

      sessions = [session("s1", "Kou")];
      pending = { cursor: 0, epoch: "e2", reset: true, events: [] };
      await until(() => names()?.join() === "Kou");
    } finally {
      manager.stopSession(INSTANCE);
    }
  }, 15_000);
});
