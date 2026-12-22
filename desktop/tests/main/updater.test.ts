import { DatabaseSync } from "node:sqlite";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopUpdater, writeBridgeStatus } from "../../src/main/updater";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kou-updater-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function payload(): { bytes: Buffer; sha256: string } {
  const bytes = Buffer.from("fake-update-archive");
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function setup() {
  const root = tempDir();
  const userDataDir = join(root, "user-data");
  const resourcesDir = join(root, "resources");
  const dataDir = join(root, "data");
  mkdirSync(join(resourcesDir, "app"), { recursive: true });
  mkdirSync(join(resourcesDir, "server"), { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(resourcesDir, "app", "version.txt"), "old-app");
  writeFileSync(join(resourcesDir, "server", "version.txt"), "old-server");
  return { root, userDataDir, resourcesDir, dataDir };
}

const TEST_KEYS = generateKeyPairSync("ed25519");
const TEST_PUBLIC_KEY = TEST_KEYS.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

function signed(manifest: Record<string, unknown>): unknown {
  return {
    ...manifest,
    signature: sign(null, Buffer.from(JSON.stringify(manifest)), TEST_KEYS.privateKey).toString("base64"),
  };
}

function manifest(version: string, asset: { sha256: string; size: number }): unknown {
  return {
    version,
    notes: "Storm refresh",
    desktop: { file: `Kou-${version}-update.zip`, ...asset },
  };
}

function feedFor(version: string, asset: { sha256: string; size: number }, bytes: Buffer) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("kou-update.json")) {
      return new Response(JSON.stringify(signed(manifest(version, asset) as Record<string, unknown>)), { status: 200 });
    }
    return new Response(new Uint8Array(bytes), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("desktop updater", () => {
  it("downloads in the background, swaps app and server in place and refreshes the window", async () => {
    const { userDataDir, resourcesDir, dataDir } = setup();
    const { bytes, sha256 } = payload();
    const { fetchImpl, calls } = feedFor("2.0.0", { sha256, size: bytes.length }, bytes);
    const events: string[] = [];
    const updater = new DesktopUpdater({
      version: "1.0.0",
      userDataDir,
      resourcesDir,
      dataDir,
      fetchImpl,
      updatePublicKey: TEST_PUBLIC_KEY,
      extract: (_zip, dest) => {
        mkdirSync(join(dest, "app"), { recursive: true });
        mkdirSync(join(dest, "server"), { recursive: true });
        writeFileSync(join(dest, "app", "version.txt"), "new-app");
        writeFileSync(join(dest, "server", "version.txt"), "new-server");
      },
      hooks: {
        waitForIdle: async () => {
          events.push("idle");
        },
        stopServer: async () => {
          events.push("stop");
        },
        startServer: async () => {
          events.push("start");
          return true;
        },
        loadRuntime: async () => {
          events.push("load");
        },
        reloadRenderer: () => {
          events.push("reload");
        },
      },
    });

    const before = await updater.status();
    expect(before.available).toBe(true);
    expect(before.latest).toBe("2.0.0");
    expect(before.canUpdate).toBe(true);

    const result = await updater.apply();
    expect(result.current).toBe("2.0.0");
    expect(result.available).toBe(false);
    expect(updater.currentVersion()).toBe("2.0.0");
    expect(readFileSync(join(resourcesDir, "app", "version.txt"), "utf8")).toBe("new-app");
    expect(readFileSync(join(resourcesDir, "server", "version.txt"), "utf8")).toBe("new-server");
    expect(existsSync(join(resourcesDir, "app.prev"))).toBe(false);
    expect(existsSync(join(resourcesDir, "server.prev"))).toBe(false);
    expect(existsSync(join(userDataDir, "updates"))).toBe(false);
    expect(events).toEqual(["idle", "stop", "load", "start", "reload"]);
    expect(calls).toContain(
      "https://updates.kouagent.dev/download/v2.0.0/Kou-2.0.0-update.zip",
    );

    writeBridgeStatus(dataDir, result);
    expect(JSON.parse(readFileSync(join(dataDir, "update", "status.json"), "utf8")).current).toBe(
      "2.0.0",
    );
  });

  it("rejects a download that fails verification and leaves the installation untouched", async () => {
    const { userDataDir, resourcesDir, dataDir } = setup();
    const { bytes } = payload();
    const { fetchImpl } = feedFor("2.0.0", { sha256: "0".repeat(64), size: bytes.length }, bytes);
    let touched = 0;
    const updater = new DesktopUpdater({
      version: "1.0.0",
      userDataDir,
      resourcesDir,
      dataDir,
      fetchImpl,
      updatePublicKey: TEST_PUBLIC_KEY,
      hooks: {
        stopServer: async () => {
          touched += 1;
        },
        startServer: async () => true,
        reloadRenderer: () => {
          touched += 1;
        },
      },
    });
    await updater.status();
    await expect(updater.apply()).rejects.toThrow(/not ready/);
    const status = await updater.status();
    expect(status.state).toBe("failed");
    expect(status.error).toMatch(/verification/);
    expect(touched).toBe(0);
    expect(readFileSync(join(resourcesDir, "app", "version.txt"), "utf8")).toBe("old-app");
    expect(readFileSync(join(resourcesDir, "server", "version.txt"), "utf8")).toBe("old-server");
  });

  it("restores the previous folders and server when the updated server does not start", async () => {
    const { userDataDir, resourcesDir, dataDir } = setup();
    const { bytes, sha256 } = payload();
    const { fetchImpl } = feedFor("2.0.0", { sha256, size: bytes.length }, bytes);
    let starts = 0;
    let reloads = 0;
    const updater = new DesktopUpdater({
      version: "1.0.0",
      userDataDir,
      resourcesDir,
      dataDir,
      fetchImpl,
      updatePublicKey: TEST_PUBLIC_KEY,
      extract: (_zip, dest) => {
        mkdirSync(join(dest, "app"), { recursive: true });
        mkdirSync(join(dest, "server"), { recursive: true });
        writeFileSync(join(dest, "app", "version.txt"), "new-app");
        writeFileSync(join(dest, "server", "version.txt"), "new-server");
      },
      hooks: {
        stopServer: async () => undefined,
        startServer: async () => {
          starts += 1;
          const marker = join(dataDir, "update", "pending.json");
          if (starts === 1) {
            const pending = JSON.parse(readFileSync(marker, "utf8"));
            expect(pending.kind).toBe("desktop");
            const backup = "kou-v1-2026-01-01T00-00-00-000Z.db";
            mkdirSync(join(dataDir, "backups"));
            const old = new DatabaseSync(join(dataDir, "backups", backup));
            old.exec("PRAGMA user_version=1; CREATE TABLE kept(id INTEGER)");
            old.close();
            writeFileSync(marker, JSON.stringify({ ...pending, databaseBackup: backup }));
            const migrated = new DatabaseSync(join(dataDir, "kou.db"));
            migrated.exec("PRAGMA user_version=2");
            migrated.close();
            return false;
          }
          return true;
        },
        reloadRenderer: () => {
          reloads += 1;
        },
      },
    });
    await updater.status();
    await expect(updater.apply()).rejects.toThrow(/did not start/);
    const status = await updater.status();
    expect(status.state).toBe("failed");
    expect(status.current).toBe("1.0.0");
    expect(starts).toBe(2);
    expect(existsSync(join(dataDir, "update", "pending.json"))).toBe(false);
    const restored = new DatabaseSync(join(dataDir, "kou.db"));
    try {
      expect(restored.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
      expect(restored.prepare("SELECT * FROM kept").all()).toEqual([]);
    } finally {
      restored.close();
    }
    expect(reloads).toBe(0);
    expect(readFileSync(join(resourcesDir, "app", "version.txt"), "utf8")).toBe("old-app");
    expect(readFileSync(join(resourcesDir, "server", "version.txt"), "utf8")).toBe("old-server");
    expect(existsSync(join(resourcesDir, "app.prev"))).toBe(false);
  });

  it("replaces a downloaded release when a newer one is published before applying", async () => {
    const { userDataDir, resourcesDir, dataDir } = setup();
    const { bytes, sha256 } = payload();
    let version = "2.0.0";
    const updater = new DesktopUpdater({
      version: "1.0.0",
      userDataDir,
      resourcesDir,
      dataDir,
      fetchImpl: ((input: string) => feedFor(version, { sha256, size: bytes.length }, bytes).fetchImpl(input)) as typeof fetch,
      updatePublicKey: TEST_PUBLIC_KEY,
      extract: (_zip, dest) => {
        for (const name of ["app", "server"]) {
          mkdirSync(join(dest, name), { recursive: true });
          writeFileSync(join(dest, name, "version.txt"), version);
        }
      },
      hooks: { stopServer: async () => undefined, startServer: async () => true, reloadRenderer: () => undefined },
    });
    await updater.status();
    await expect.poll(async () => (await updater.status()).state).toBe("ready");
    version = "3.0.0";
    await updater.status(true);
    expect((await updater.apply()).current).toBe("3.0.0");
    expect(readFileSync(join(resourcesDir, "app", "version.txt"), "utf8")).toBe("3.0.0");
  });

  it("does not offer applying in development builds without a packaged resources folder", async () => {
    const { userDataDir, dataDir } = setup();
    const { bytes, sha256 } = payload();
    const { fetchImpl } = feedFor("2.0.0", { sha256, size: bytes.length }, bytes);
    const updater = new DesktopUpdater({
      version: "1.0.0",
      userDataDir,
      resourcesDir: null,
      dataDir,
      fetchImpl,
      updatePublicKey: TEST_PUBLIC_KEY,
    });
    const status = await updater.status();
    expect(status.available).toBe(true);
    expect(status.canUpdate).toBe(false);
    expect(status.state).toBe("idle");
  });
});
