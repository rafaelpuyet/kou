import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { desktopRoot } from "./helpers";

const kouRoot = resolve(desktopRoot, "..");

export function freshDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// Temp server folder with its own config; reuses the repo node_modules through a junction.
export function createHarnessDir(): string {
  const dir = freshDir("kou-e2e-harness-");
  mkdirSync(join(dir, "src"), { recursive: true });
  const entry = pathToFileURL(join(kouRoot, "src", "index.ts")).href;
  writeFileSync(join(dir, "src", "index.ts"), `import ${JSON.stringify(entry)};\n`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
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
  symlinkSync(join(kouRoot, "node_modules"), join(dir, "node_modules"), "junction");
  return dir;
}

export function removeHarnessDir(dir: string): void {
  if (!dir) return;
  const link = join(dir, "node_modules");
  try {
    unlinkSync(link);
  } catch {
    try {
      rmdirSync(link);
    } catch {
      // Junction already gone.
    }
  }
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
    KOU_NODE: process.execPath,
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
  // Providers step: either the detected list or an error notice, both offer "Continue without syncing".
  const skip = page.getByRole("button", { name: "Continue without syncing" });
  await skip.waitFor({ state: "visible", timeout: 60_000 });
  await skip.click();
  await page.locator("#onboarding-provider").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Save and continue" }).click();
  const finish = page.getByRole("button", { name: "Save voice settings" });
  await finish.waitFor({ state: "visible", timeout: 60_000 });
  await finish.click();
  // Point memory at external endpoints so the test never downloads local models.
  await page.getByRole("button", { name: "Save memory settings" }).waitFor({ state: "visible", timeout: 60_000 });
  await page.locator(".onboarding-screen .welcome-change").first().click();
  await page
    .locator('input[name="onboarding-memory-embedder-provider"][value="http"]')
    .check({ force: true });
  await page.locator("#onboarding-memory-embedder-url").fill("http://127.0.0.1:9/v1");
  await page.locator("#onboarding-memory-embedder-model").fill("test-embedding");
  await page
    .locator('input[name="onboarding-memory-reranker-provider"][value="off"]')
    .check({ force: true });
  await page.getByRole("button", { name: "Save memory settings" }).click();
  await page.locator("#onboarding-session-name").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByRole("button", { name: "Start" }).click();
}
