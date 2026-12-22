// The browser handoff hub: one person-facing takeover over /browser/live. The page stays
// headless; the hub relays JPEG frames out and pointer/keyboard input in through CDP.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { BrowserHandoffHub, type BrowserHandoffPublisher } from "./browser-handoff.js";
import type { BrowserSession } from "./browser.js";

interface CdpCall {
  method: string;
  params?: Record<string, unknown>;
}

class FakeCdp {
  readonly calls: CdpCall[] = [];
  detached = false;
  private readonly listeners = new Map<string, ((params: never) => void)[]>();

  on(event: string, handler: (params: never) => void): void { this.listeners.set(event, [...(this.listeners.get(event) ?? []), handler]); }
  emit(event: string, params: unknown): void { for (const handler of this.listeners.get(event) ?? []) handler(params as never); }
  async send(method: string, params?: Record<string, unknown>): Promise<void> { this.calls.push({ method, params }); }
  async detach(): Promise<void> { this.detached = true; }
}

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly sent: Record<string, unknown>[] = [];
  closeCode: number | undefined;

  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  receive(message: Record<string, unknown>): void { this.emit("message", JSON.stringify(message)); }

  close(code?: number): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.closeCode = code;
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

interface Harness {
  hub: BrowserHandoffHub;
  cdp: FakeCdp;
  published: { id: string; message: string; expiresAt: number; sessionId: string }[];
  closed: { id: string; status: string; sessionId: string }[];
}

function harness(timeoutMs = 60_000): Harness {
  const cdp = new FakeCdp();
  const page = {
    viewportSize: () => ({ width: 800, height: 600 }),
    context: () => ({ newCDPSession: async () => cdp }),
    evaluate: async () => ({ width: 800, height: 600 }),
  };
  const hub = new BrowserHandoffHub({ getPage: async () => page } as unknown as BrowserSession, { timeoutMs });
  const published: Harness["published"] = [];
  const closed: Harness["closed"] = [];
  const publisher: BrowserHandoffPublisher = {
    open: (id, message, expiresAt, sessionId) => {
      published.push({ id, message, expiresAt, sessionId });
      return published.length;
    },
    close: (id, status, sessionId) => { closed.push({ id, status, sessionId }); },
  };
  hub.setPublisher(publisher);
  return { hub, cdp, published, closed };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The hub's timer is unref'd, so the test needs a live handle to keep the process alive. */
async function withKeepAlive<T>(work: () => Promise<T>): Promise<T> {
  const handle = setInterval(() => undefined, 1000);
  try {
    return await work();
  } finally {
    clearInterval(handle);
  }
}

describe("browser handoff hub", () => {
  it("publishes, connects the viewer, relays frames and input, confirms, and rejects bad ids or second viewers", async () => {
    const { hub, cdp, published, closed } = harness();
    const pending = hub.request("  Iniciá sesión  ", "run-1");
    assert.deepEqual([published.length, published[0]?.message, published[0]?.sessionId, (published[0]?.expiresAt ?? 0) > Date.now()], [1, "Iniciá sesión", "run-1", true]);
    const wrong = new FakeSocket();
    await hub.accept(wrong as unknown as WebSocket, "otro-id");
    assert.deepEqual([wrong.closeCode, wrong.sent[0]?.["type"]], [1008, "error"]);
    const ws = new FakeSocket();
    await hub.accept(ws as unknown as WebSocket, published[0]!.id);
    assert.deepEqual(ws.sent[0], { type: "ready", width: 800, height: 600, message: "Iniciá sesión" });
    assert.ok(cdp.calls.some((call) => call.method === "Page.startScreencast"));
    const second = new FakeSocket();
    await hub.accept(second as unknown as WebSocket, published[0]!.id);
    assert.deepEqual([second.closeCode, second.sent[0]?.["type"]], [1009, "error"]);
    cdp.emit("Page.screencastFrame", { data: "aGVsbG8=", sessionId: 7 });
    assert.deepEqual(ws.sent.at(-1), { type: "frame", data: "aGVsbG8=" });
    assert.ok(cdp.calls.some((call) => call.method === "Page.screencastFrameAck"));

    ws.receive({ type: "mouse", action: "down", x: 10, y: 20, button: "left", clickCount: 1 });
    ws.receive({ type: "mouse", action: "up", x: 12, y: 22, button: "right", clickCount: 2 });
    ws.receive({ type: "wheel", x: 5, y: 6, deltaX: 0, deltaY: 120 });
    ws.receive({ type: "text", text: "user@example.com" });
    ws.receive({ type: "key", action: "down", key: "Enter", code: "Enter", vk: 13 });
    ws.receive({ type: "key", action: "up", key: "Enter", code: "Enter", vk: 13 });
    ws.receive({ type: "key", action: "down", key: "@", code: "KeyQ", vk: 81, modifiers: 3 });
    ws.receive({ type: "key", action: "up", key: "@", code: "KeyQ", vk: 81, modifiers: 3 });
    ws.receive({ type: "confirm" });
    await tick();

    const inputs = cdp.calls.filter((call) => call.method === "Input.dispatchMouseEvent");
    assert.deepEqual(
      inputs.slice(0, 2).map((call) => [call.params?.["type"], call.params?.["button"], call.params?.["buttons"]]),
      [["mousePressed", "left", 1], ["mouseReleased", "right", 2]],
    );
    assert.deepEqual([inputs[2]?.params?.["type"], inputs[2]?.params?.["deltaY"]], ["mouseWheel", 120]);
    assert.deepEqual(cdp.calls.find((call) => call.method === "Input.insertText")?.params, { text: "user@example.com" });
    const keys = cdp.calls.filter((call) => call.method === "Input.dispatchKeyEvent");
    assert.deepEqual(keys.map((call) => [call.params?.["type"], call.params?.["text"]]), [
      ["keyDown", "\r"],
      ["keyUp", undefined],
      ["keyDown", "@"],
      ["keyUp", undefined],
    ]);
    assert.deepEqual(await pending, { status: "confirmed" });
    assert.deepEqual(closed, [{ id: published[0]!.id, status: "confirmed", sessionId: "run-1" }]);
    assert.ok(ws.sent.some((event) => event["type"] === "done" && event["status"] === "confirmed"));
    assert.equal(cdp.detached, true);
    // A late message after closing does not revive the request.
    ws.receive({ type: "text", text: "tarde" });
    await tick();
    assert.equal(hub.active, false);
  });

  it("expires when nobody connects in time", async () => {
    const { hub, published, closed } = harness(25);
    assert.deepEqual(await withKeepAlive(() => hub.request("Verificá el código", "run-1")), { status: "no-connection" });
    assert.deepEqual(closed, [{ id: published[0]!.id, status: "expired", sessionId: "run-1" }]);
    assert.equal(hub.active, false);
  });

  it("publishes and closes in a separate chat session while keeping the run key for the page", async () => {
    const { hub, published, closed } = harness();
    const pending = hub.request("Iniciá sesión", "run-tab-7", undefined, "chat-7");
    assert.deepEqual([published[0]?.sessionId, published[0]?.message], ["chat-7", "Iniciá sesión"]);
    hub.cancelActive();
    assert.deepEqual(await pending, { status: "cancelled" });
    assert.deepEqual(closed, [{ id: published[0]!.id, status: "cancelled", sessionId: "chat-7" }]);
  });

  it("rejects a second request while pending and cancels via cancelActive or signal", async () => {
    const { hub, published } = harness();
    const first = hub.request("primera", "run-1");
    assert.deepEqual(await hub.request("segunda", "run-1"), { status: "busy" });
    hub.cancelActive();
    assert.deepEqual(await first, { status: "cancelled" });
    assert.equal(published.length, 1);
    const controller = new AbortController();
    const next = hub.request("Entrá al panel", "run-1", controller.signal);
    assert.equal(published.length, 2);
    controller.abort();
    assert.deepEqual(await next, { status: "cancelled" });
  });

  it("restarts the full wait when the viewer leaves without confirming", async () => {
    const { hub, published, closed } = harness(60);
    await withKeepAlive(async () => {
      const pending = hub.request("Entrá al panel", "run-1");
      const ws = new FakeSocket();
      await hub.accept(ws as unknown as WebSocket, published[0]!.id);
      // Once connected the clock does not run: more than 60 ms pass and it is still pending.
      await sleep(90);
      assert.equal(hub.active, true);
      ws.close();
      assert.deepEqual([hub.active, closed.length], [true, 0]);
      // Leaving without confirming starts a fresh full wait.
      await sleep(30);
      assert.equal(hub.active, true);
      assert.deepEqual(await pending, { status: "no-connection" });
      assert.deepEqual(closed, [{ id: published[0]!.id, status: "expired", sessionId: "run-1" }]);
    });
  });

  it("validates presence and message length before publishing", async () => {
    const bare = new BrowserHandoffHub({ getPage: async () => ({}) } as unknown as BrowserSession);
    assert.deepEqual([await bare.request("hola", "run-1"), await bare.request("   ", "run-1")], [{ status: "no-person" }, { status: "no-person" }]);
    const { hub, published } = harness();
    assert.deepEqual(await hub.request("   ", "run-1"), { status: "no-person" });
    assert.throws(() => hub.request("uno dos tres cuatro cinco seis", "run-1"), /5 words or fewer/);
    assert.equal(published.length, 0);
    const pending = hub.request("uno dos tres cuatro cinco", "run-1");
    assert.equal(published.length, 1);
    hub.cancelActive();
    assert.deepEqual(await pending, { status: "cancelled" });
  });
});
