// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KouApi } from "../../src/renderer/src/api/client";
import { parseCallLiveEvent } from "../../src/renderer/src/api/models";
import { useCallStore } from "../../src/renderer/src/store/call";

const api = vi.hoisted(() => ({
  callStatus: vi.fn(),
  issueTicket: vi.fn(async () => "ticket"),
  callLiveUrl: vi.fn((call: { resume?: string }) => `ws://host/${call.resume ?? "new"}`),
  parseLiveEvent: (raw: unknown): unknown => raw,
}));
vi.mock("../../src/renderer/src/session/manager", () => ({ apiFor: async () => api as unknown as KouApi }));

class Socket {
  static readonly OPEN = 1;
  static all: Socket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    Socket.all.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  Socket.all = [];
  api.parseLiveEvent = parseCallLiveEvent;
  api.callStatus.mockResolvedValue({ available: true, busy: false, ringing: false, callId: "" });
  vi.stubGlobal("WebSocket", Socket);
  const node = { connect() {}, disconnect() {}, gain: { value: 1 } };
  vi.stubGlobal("AudioContext", class {
    resume = async () => {};
    close = async () => {};
    createMediaStreamSource = () => node;
    createScriptProcessor = () => node;
    createGain = () => node;
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [] }) },
  });
  useCallStore.getState().startOutgoing("home", "chat");
  await vi.advanceTimersByTimeAsync(0);
});

afterEach(() => {
  useCallStore.getState().endCall();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("comes back to the same call after a silent or closed connection, and gives up when it is over", async () => {
  const [first] = Socket.all;
  first?.emit({ type: "ready", callId: "call-1" });
  first?.emit({ type: "listening" });
  await vi.advanceTimersByTimeAsync(7_000);
  expect(useCallStore.getState().reconnecting).toBe(false);

  api.callStatus.mockRejectedValueOnce(new Error("offline"));
  api.callStatus.mockResolvedValue({ available: true, busy: false, ringing: false, callId: "call-1" });
  await vi.advanceTimersByTimeAsync(2_500);
  expect(useCallStore.getState()).toMatchObject({ status: "live", reconnecting: true });
  await vi.advanceTimersByTimeAsync(2_000);
  const second = Socket.all[1];
  expect(second?.url).toBe("ws://host/call-1");
  second?.emit({ type: "ready", callId: "call-1", turns: [{ role: "user", text: "Book it", at: 1 }, { role: "assistant", text: "Booked", at: 2 }] });
  expect(useCallStore.getState().reconnecting).toBe(false);
  expect(useCallStore.getState().turns.map((turn) => turn.text)).toEqual(["Book it", "Booked"]);

  api.callStatus.mockResolvedValue({ available: true, busy: false, ringing: false, callId: "" });
  second?.onclose?.({ code: 1006 });
  await vi.advanceTimersByTimeAsync(0);
  expect(useCallStore.getState()).toMatchObject({ status: "failed", errorKey: "call.lost" });
});

it("ends at once with a server that cannot hold the call", async () => {
  Socket.all[0]?.emit({ type: "ready" });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(useCallStore.getState().status).toBe("live");
  Socket.all[0]?.onclose?.({ code: 1006 });
  expect(useCallStore.getState()).toMatchObject({ status: "failed", errorKey: "call.failed" });
});
