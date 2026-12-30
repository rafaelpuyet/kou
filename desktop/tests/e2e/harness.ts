import { copyFileSync, cpSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { desktopRoot } from "./helpers";

const kouRoot = resolve(desktopRoot, "..");

export function freshDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// Temp server folder with its own config and the newest server built in the repo.
export function createHarnessDir(): string {
  const dir = freshDir("kou-e2e-harness-");
  const builds = ["release", "debug"].map((profile) => join(kouRoot, "target", profile)).filter((build) => existsSync(join(build, "kou.exe")));
  const newest = builds.sort((a, b) => statSync(join(b, "kou.exe")).mtimeMs - statSync(join(a, "kou.exe")).mtimeMs)[0];
  if (!newest) throw new Error("build the server first: npm run build:server");
  copyFileSync(join(newest, "kou.exe"), join(dir, "KouServer.exe"));
  copyFileSync(join(newest, "DirectML.dll"), join(dir, "DirectML.dll"));
  cpSync(join(kouRoot, "skills"), join(dir, "skills"), { recursive: true });
  writeFileSync(
    join(dir, "kou.config.json"),
    JSON.stringify(
      {
        gateway: { channels: ["push"], push: { port: 8788, openTunnel: false } },
      },
      null,
      2,
    ),
  );
  return dir;
}

export function removeHarnessDir(dir: string): void {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Best effort cleanup of a temp folder.
  }
}

export function harnessEnv(harnessDir: string, dataDir: string): Record<string, string> {
  return {
    KOU_SERVER_DIR: harnessDir,
    KOU_DESKTOP_DATA_DIR: dataDir,
  };
}

export function readPairCode(dataDir: string): string | null {
  const file = join(dataDir, "kou.db");
  if (!existsSync(file)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const row = db
      .prepare("SELECT code FROM push_codes WHERE expires_at > ? ORDER BY rowid DESC LIMIT 1")
      .get(Date.now()) as { code?: unknown } | undefined;
    return typeof row?.code === "string" && row.code.trim() ? row.code.trim() : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function waitForPairCode(dataDir: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const code = readPairCode(dataDir);
    if (code) return code;
    await new Promise((done) => setTimeout(done, 400));
  }
  throw new Error("Pair code was not written to kou.db");
}

export async function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise((done) => setTimeout(done, 400));
  }
  throw new Error(`Harness at ${url} did not become healthy`);
}

export async function finishProvidersStep(page: Page): Promise<void> {
  // Providers step: either the detected list or an error notice, both offer "Use an API key".
  // Setup starts the local downloads by itself; answer for the server so the test never fetches models.
  for (const route of ["**/voice/prepare", "**/memory/prepare"]) {
    await page.route(route, (request) => request.fulfill({ json: { ok: true, models: {} } }));
  }
  const skip = page.getByRole("button", { name: "Use an API key" });
  await skip.waitFor({ state: "visible", timeout: 60_000 });
  await skip.click();
  await page.locator("#onboarding-provider").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Save and continue" }).click();
  await page.locator("#onboarding-session-name").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByRole("button", { name: "Start", exact: true }).click();
}
