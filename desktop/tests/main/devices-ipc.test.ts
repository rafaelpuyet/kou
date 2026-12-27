import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstanceStore } from "../../src/main/instances";
import { revokeLocalDevice } from "../../src/main/ipc";

vi.mock("electron", () => ({
  app: { getLocale: () => "en", isPackaged: false, getPath: () => tmpdir() },
  dialog: { showMessageBox: vi.fn(), showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn() },
  Notification: { isSupported: () => false },
  powerSaveBlocker: { start: vi.fn(), isStarted: () => false, stop: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (buffer: Buffer) => buffer.toString(),
  },
}));

const dirs: string[] = [];
const closes: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDirWithToken(token: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "kou-devices-"));
  dirs.push(dir);
  if (token !== null) {
    mkdirSync(join(dir, "push"), { recursive: true });
    writeFileSync(join(dir, "push", "host-admin.token"), token);
  }
  return dir;
}

async function fakeServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  closes.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${address.port}`;
}

describe("devices ipc helper", () => {
  it("revokes a device using the trimmed local host admin token", async () => {
    const dir = tempDirWithToken("  a1b2c3d4 \n");
    let seen: {
      method?: string;
      url?: string;
      token?: string | string[];
      contentType?: string | string[];
      body?: string;
    } = {};
    const url = await fakeServer((req, body, res) => {
      seen = {
        method: req.method,
        url: req.url,
        token: req.headers["x-kou-host-token"],
        contentType: req.headers["content-type"],
        body,
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    await revokeLocalDevice(dir, "dev-2", url);
    expect(seen.method).toBe("POST");
    expect(seen.url).toBe("/devices/revoke");
    expect(seen.token).toBe("a1b2c3d4");
    expect(seen.contentType).toContain("application/json");
    expect(JSON.parse(seen.body ?? "{}")).toEqual({ id: "dev-2" });
  });

  it("links the same address again in place instead of adding a second instance", () => {
    const store = new InstanceStore(tempDirWithToken(null));
    const link = (baseUrl: string, token: string) => store.add({ name: "Casa", baseUrl, mode: "remote", token });
    const first = link("http://192.0.2.5:8788", "old");
    const other = link("http://192.0.2.6:8788", "other");
    expect(link("http://192.0.2.5:8788/", "new").id).toBe(first.id);
    expect(store.list().instances.map((item) => item.id)).toEqual([first.id, other.id]);
    expect([store.getToken(first.id), store.getToken(other.id)]).toEqual(["new", "other"]);
  });

  it("reports the server message and rejects missing data or token", async () => {
    const dir = tempDirWithToken("secret-token");
    const url = await fakeServer((_req, _body, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Host token rejected" }));
    });

    await expect(revokeLocalDevice(dir, "dev-2", url)).rejects.toThrow("Host token rejected");
    await expect(revokeLocalDevice(null, "dev-2", url)).rejects.toThrow(/data folder/i);
    await expect(revokeLocalDevice(tempDirWithToken(null), "dev-2", url)).rejects.toThrow(
      /admin token/i,
    );
  });
});
