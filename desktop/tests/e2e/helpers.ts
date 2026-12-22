import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";

const require = createRequire(import.meta.url);
const electronPath = require("electron") as string;

export const desktopRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const screenshotDir = join(desktopRoot, "test-results", "screenshots");

export interface LaunchOptions {
  userData?: string;
  prefs?: Record<string, unknown>;
  bounds?: { width: number; height: number; x?: number; y?: number; maximized?: boolean };
  env?: Record<string, string>;
  args?: string[];
  keepUserData?: boolean;
}

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  userData: string;
  close(): Promise<void>;
}

export async function launchApp(options: LaunchOptions = {}): Promise<LaunchedApp> {
  const userData = options.userData ?? mkdtempSync(join(tmpdir(), "kou-e2e-"));
  mkdirSync(userData, { recursive: true });
  if (options.prefs) {
    writeFileSync(join(userData, "prefs.json"), JSON.stringify(options.prefs, null, 2));
  }
  if (options.bounds) {
    writeFileSync(join(userData, "window-state.json"), JSON.stringify(options.bounds, null, 2));
  }
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    KOU_USER_DATA: userData,
    ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
    ...(options.env ?? {}),
  };
  const app = await electron.launch({
    executablePath: electronPath,
    args: [desktopRoot, ...(options.args ?? [])],
    env,
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  return {
    app,
    page,
    userData,
    async close() {
      await app.close();
      if (!options.keepUserData && !options.userData) {
        rmSync(userData, { recursive: true, force: true });
      }
    },
  };
}

export async function waitForCapturePage(app: ElectronApplication, timeoutMs = 15_000): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = app.windows().find((window) => window.url().includes("#capture"));
    if (found) {
      await found.waitForLoadState("domcontentloaded");
      return found;
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error("Capture editor window did not open");
}

export async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.waitForTimeout(350);
}

export async function capture(page: Page, name: string): Promise<string> {
  mkdirSync(screenshotDir, { recursive: true });
  const path = join(screenshotDir, `${name}.png`);
  await page.screenshot({ path });
  return path;
}
