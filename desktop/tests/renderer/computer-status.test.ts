import { afterEach, describe, expect, it, vi } from "vitest";
import { KouApi } from "../../src/renderer/src/api/client";
import { createComputerOverlaySync } from "../../src/renderer/src/lib/computer-status";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function api() {
  return new KouApi({ baseUrl: "http://127.0.0.1:8788", token: "device-token" });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("computer status client", () => {
  it("reads GET /computer/status with device auth", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ active: true, available: true }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await api().computerStatus()).toEqual({ active: true, available: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/computer/status");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer device-token");
  });

  it("falls back to inactive and unavailable on 404 or network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ error: "not found" }, 404)));
    expect(await api().computerStatus()).toEqual({ active: false, available: false });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await api().computerStatus()).toEqual({ active: false, available: false });
  });
});

describe("computer overlay sync", () => {
  it("calls setActive only when the status changes and hides on cleanup", async () => {
    const calls: boolean[] = [];
    let active = true;
    const sync = createComputerOverlaySync(
      async () => ({ computerStatus: async () => ({ active, available: true }) }),
      { setActive: async (value) => { calls.push(value); } },
      100,
    );
    await sync.pollOnce();
    await sync.pollOnce();
    expect(calls).toEqual([true]);
    active = false;
    await sync.pollOnce();
    expect(calls).toEqual([true, false]);

    active = true;
    await sync.pollOnce();
    expect(calls).toEqual([true, false, true]);
    sync.stop();
    expect(calls).toEqual([true, false, true, false]);
  });

  it("polls while active, stops after stop and treats failures as inactive", async () => {
    vi.useFakeTimers();
    const calls: boolean[] = [];
    let active = true;
    const sync = createComputerOverlaySync(
      async () => ({
        computerStatus: async () => ({ active, available: true }),
      }),
      { setActive: async (value) => { calls.push(value); } },
      100,
    );
    sync.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([true]);

    active = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual([true, false]);

    active = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual([true, false, true]);

    sync.stop();
    expect(calls).toEqual([true, false, true, false]);
    active = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([true, false, true, false]);

    const failing = createComputerOverlaySync(
      async () => ({ computerStatus: async () => { throw new Error("offline"); } }),
      { setActive: async (value) => { calls.push(value); } },
      100,
    );
    await failing.pollOnce();
    expect(calls.at(-1)).toBe(false);
  });
});
