import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { UPDATE_PUBLIC_KEY } from "../../src/main/updater-manifest";
import type { KouBridge } from "../../src/shared/types";
import { desktopRoot } from "./helpers";

type KouWindow = Window & { kou: KouBridge; survives?: boolean };

const electronExe = createRequire(import.meta.url)("electron") as string;
const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

function replaceAll(source: string, from: string, to: string): string {
  if (!source.includes(from)) throw new Error(`the built runtime no longer contains ${from}`);
  return source.replaceAll(from, to);
}

/** Hard links the Electron runtime under the product name, so the app runs as a packaged install. */
function linkElectron(target: string): void {
  const source = dirname(electronExe);
  for (const name of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!name.isFile() || name.name === "default_app.asar") continue;
    const from = join(name.parentPath, name.name);
    const to = join(target, from.slice(source.length)).replace(/electron\.exe$/, "Kou.exe");
    mkdirSync(dirname(to), { recursive: true });
    try {
      linkSync(from, to);
    } catch {
      cpSync(from, to);
    }
  }
}

function writeBuild(root: string, version: string, port: number, patch: (runtime: string) => string): void {
  cpSync(join(desktopRoot, "out"), join(root, "app", "out"), { recursive: true });
  writeFileSync(
    join(root, "app", "package.json"),
    JSON.stringify({ name: "kou-desktop", version, type: "module", main: "./out/main/index.js" }),
  );
  const file = join(root, "app", "out", "main", "runtime.js");
  let runtime = readFileSync(file, "utf8");
  runtime = replaceAll(runtime, "http://127.0.0.1:8788", `http://127.0.0.1:${port}`);
  runtime = replaceAll(runtime, UPDATE_PUBLIC_KEY, publicKey);
  // The real autostart entry of this Windows user must stay untouched.
  runtime = replaceAll(runtime, "app.setLoginItemSettings(", "void (");
  writeFileSync(file, patch(runtime));
  mkdirSync(join(root, "server", "dist"), { recursive: true });
  writeFileSync(join(root, "server", "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(root, "server", "dist", "index.js"),
    `import { createServer } from "node:http";
createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)} }));
}).listen(${port}, "127.0.0.1");`,
  );
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => probe.once("listening", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

const mainState = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => ({
    pid: process.pid,
    windows: BrowserWindow.getAllWindows().map((win) => win.id),
  }));
const appInfo = (page: Page) => page.evaluate(() => (window as unknown as KouWindow).kou.app.info());
const waitReady = (page: Page) =>
  expect
    .poll(() => page.evaluate(async () => (await (window as unknown as KouWindow).kou.update.check()).state), {
      timeout: 30_000,
    })
    .toBe("ready");

test.describe("in-place update", () => {
  test.skip(process.platform !== "win32", "the desktop app ships for Windows");

  test("runs the new main code in the same window and process, and goes back when it cannot start", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "kou-swap-"));
    const install = join(sandbox, "install");
    const resources = join(install, "resources");
    const userData = join(sandbox, "profile");
    const port = await freePort();
    let feed: Server | undefined;
    let app: ElectronApplication | undefined;
    let served: { manifest: string; zip: Buffer } | null = null;

    const publish = (version: string, patch: (runtime: string) => string) => {
      const stage = join(sandbox, `build-${version}`);
      writeBuild(stage, version, port, patch);
      const zip = join(sandbox, `${version}.zip`);
      const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
      expect(spawnSync(tar, ["-a", "-cf", zip, "-C", stage, "app", "server"]).status).toBe(0);
      const bytes = readFileSync(zip);
      const manifest = {
        version,
        desktop: { file: "update.zip", sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length },
      };
      const signature = sign(null, Buffer.from(JSON.stringify(manifest)), keys.privateKey).toString("base64");
      served = { manifest: JSON.stringify({ ...manifest, signature }), zip: bytes };
    };
    const serverVersion = async () =>
      ((await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { version: string }).version;

    try {
      linkElectron(install);
      writeBuild(resources, "1.0.0", port, (runtime) => runtime);
      mkdirSync(userData, { recursive: true });
      writeFileSync(join(userData, "prefs.json"), JSON.stringify({ language: "en" }));
      feed = createServer((req, res) => {
        if (!served) res.writeHead(404).end();
        else res.end(req.url?.endsWith(".zip") ? served.zip : served.manifest);
      }).listen(0, "127.0.0.1");
      await new Promise((done) => feed?.once("listening", done));

      app = await electron.launch({
        executablePath: join(install, "Kou.exe"),
        env: {
          ...(process.env as Record<string, string>),
          KOU_USER_DATA: userData,
          KOU_DESKTOP_DATA_DIR: join(sandbox, "server", "data"),
          KOU_SERVER_DIR: "",
          KOU_NODE: process.execPath,
          KOU_UPDATE_URL: `http://127.0.0.1:${(feed.address() as AddressInfo).port}/kou-update.json`,
          LOCALAPPDATA: join(sandbox, "local"),
          APPDATA: join(sandbox, "roaming"),
          USERPROFILE: join(sandbox, "home"),
        },
      });
      const page = await app.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      const before = await mainState(app);
      expect(await appInfo(page)).toMatchObject({ version: "1.0.0", platform: "win32", isPackaged: true });
      await page.evaluate(() => (window as unknown as KouWindow).kou.host.start());
      await expect
        .poll(() => page.evaluate(async () => (await (window as unknown as KouWindow).kou.host.status()).state))
        .toBe("running");
      expect(await serverVersion()).toBe("1.0.0");

      publish("2.0.0", (runtime) => replaceAll(runtime, "platform: process.platform", 'platform: "new-main-code"'));
      await waitReady(page);
      await page.evaluate(() => {
        (window as unknown as KouWindow).survives = true;
        void (window as unknown as KouWindow).kou.update.apply();
      });
      await page.waitForFunction(() => (window as unknown as KouWindow).survives === undefined, null, { timeout: 40_000 });
      expect(await appInfo(page)).toMatchObject({ version: "2.0.0", platform: "new-main-code" });
      expect(await mainState(app)).toEqual(before);
      expect(await serverVersion()).toBe("2.0.0");
      await expect.poll(() => existsSync(join(resources, "app.prev"))).toBe(false);
      // The picture that covered the reload leaves once the new interface is shown.
      await expect.poll(() => app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children.length)).toBe(0);

      const breakages: Array<[string, string, (runtime: string) => string]> = [
        ["3.0.0", "Unexpected token", (runtime) => `${runtime}\n}`],
        // Fails halfway through its startup, after taking over the IPC channels.
        ["3.1.0", "broken build", (runtime) => replaceAll(runtime, "Menu.setApplicationMenu(null)", 'throw new Error("broken build")')],
      ];
      for (const [version, message, patch] of breakages) {
        publish(version, patch);
        await waitReady(page);
        const failure = await page.evaluate(() =>
          (window as unknown as KouWindow).kou.update.apply().then(
            () => "",
            (error: Error) => error.message,
          ),
        );
        expect(failure).toContain(message);
        expect(await appInfo(page)).toMatchObject({ version: "2.0.0", platform: "new-main-code" });
        expect(await mainState(app)).toEqual(before);
        expect(await serverVersion()).toBe("2.0.0");
        expect((await page.evaluate(() => (window as unknown as KouWindow).kou.host.status())).ownsProcess).toBe(true);
      }

      // The restored runtime can still update.
      publish("4.0.0", (runtime) => runtime);
      await waitReady(page);
      await page.evaluate(() => void (window as unknown as KouWindow).kou.update.apply());
      await expect.poll(async () => (await appInfo(page).catch(() => null))?.version, { timeout: 40_000 }).toBe("4.0.0");
      await expect.poll(() => serverVersion().catch(() => ""), { timeout: 40_000 }).toBe("4.0.0");
      expect(await mainState(app)).toEqual(before);

      await app.close();
      app = undefined;
      await expect(serverVersion()).rejects.toThrow();
    } finally {
      await app?.close();
      feed?.close();
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  });
});
