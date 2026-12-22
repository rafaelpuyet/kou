import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostController } from "../../src/main/host";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (text: string) => Buffer.from(text, "utf8"),
    decryptString: (buffer: Buffer) => buffer.toString("utf8"),
  },
}));

const dirs: string[] = [];
afterEach(() => {
  spawnMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    exitCode: number | null;
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = 0;
  child.pid = 4242;
  child.kill = vi.fn();
  return child;
}

async function serverHost(): Promise<{ host: HostController; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
  dirs.push(dir);
  mkdirSync(join(dir, "server", "dist"), { recursive: true });
  writeFileSync(join(dir, "server", "dist", "index.js"), "", "utf8");
  const host = new HostController({
    userDataDir: dir,
    appRoot: dir,
    packaged: false,
    enabled: true,
    onStatus: () => {},
  });
  await host.saveConfig({
    provider: "synthetic",
    baseUrl: "http://192.0.2.10:4010/v1",
    model: "synthetic-model",
    apiKey: "test-key",
  });
  return { host, dir };
}

describe("desktop host process supervision", () => {
  it("turns an asynchronous spawn error into a failed state instead of crashing", async () => {
    const { host } = await serverHost();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const child = fakeChild();
    spawnMock.mockReturnValueOnce(child);
    const start = host.start();
    await vi.waitFor(() => expect(child.listenerCount("error")).toBe(1));
    child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    const status = await start;
    expect(status.state).toBe("failed");
    expect(status.error).toBe("spawn-failed");
    expect(status.ownsProcess).toBe(false);
    expect((host as unknown as { healthTimer: unknown }).healthTimer).toBeNull();
    await host.stop();
  });

  it("keeps stdout and stderr line buffers separate when chunks interleave", async () => {
    const { host } = await serverHost();
    let healthCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        healthCalls += 1;
        return new Response(null, { status: healthCalls === 1 ? 503 : 200 });
      }),
    );
    const child = fakeChild();
    spawnMock.mockReturnValueOnce(child);
    spawnMock.mockImplementation(() => {
      const killer = fakeChild();
      queueMicrotask(() => killer.emit("exit", 0));
      return killer;
    });
    const status = await host.start();
    expect(status.state).toBe("running");
    child.stderr.emit("data", Buffer.from("stderr partial"));
    child.stdout.emit("data", Buffer.from("Pair phone code=ABC123\n"));
    child.stderr.emit("data", Buffer.from("\n"));
    const next = host.status();
    expect(next.pairCode).toBe("ABC123");
    await host.stop();
  });

  it("monitors an adopted running server and restarts when it stops answering", async () => {
    vi.useFakeTimers();
    let alive = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: alive ? 200 : 503 })),
    );
    const dir = mkdtempSync(join(tmpdir(), "kou-host-"));
    dirs.push(dir);
    const host = new HostController({
      userDataDir: dir,
      appRoot: dir,
      packaged: false,
      enabled: true,
      onStatus: () => {},
    });
    try {
      const adopted = await host.refresh();
      expect(adopted.state).toBe("running");
      expect(adopted.ownsProcess).toBe(false);
      expect((host as unknown as { healthTimer: unknown }).healthTimer).not.toBeNull();
      alive = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(host.status().state).toBe("starting");
    } finally {
      await host.stop();
    }
  });
});
