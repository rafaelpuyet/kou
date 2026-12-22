import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { desktopRoot } from "./helpers";

export const enabled = process.env.KOU_PACKAGED_E2E === "1" && process.platform === "win32";
export const version = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")).version as string;
export const installerPath = resolve(
  process.env.KOU_PACKAGED_INSTALLER ?? join(desktopRoot, "..", "..", `Kou-Setup-${version}.exe`),
);

export const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const UNINSTALL_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
const APP_ID = "com.kou.desktop";

export const realLocalAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
const realRoaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
const realProfile = process.env.USERPROFILE ?? homedir();
export const startMenuShortcut = join(realRoaming, "Microsoft", "Windows", "Start Menu", "Programs", "Kou.lnk");
export const desktopShortcut = join(realProfile, "Desktop", "Kou.lnk");

/** Same UUID v5 electron-builder derives from appId for its NSIS install registry key. */
function nsisGuid(appId: string): string {
  const namespace = Buffer.from("50e065bc313411e69bab38c9862bdaf3", "hex");
  const hash = createHash("sha1").update(namespace).update(appId).digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export const installKey = `HKCU\\Software\\${nsisGuid(APP_ID)}`;

function queryRegistry(args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync("reg.exe", args, { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "" };
}

export function regQueryValue(key: string, name: string): string | null {
  const result = queryRegistry(["query", key, "/v", name]);
  if (result.status !== 0) return null;
  const match = new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, "m").exec(result.stdout);
  return match?.[1]?.trim() ?? null;
}

export function regKeyExists(key: string): boolean {
  return queryRegistry(["query", key]).status === 0;
}

export function regSetValue(key: string, name: string, value: string): void {
  spawnSync("reg.exe", ["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"], { stdio: "ignore" });
}

export function regDeleteKey(key: string): void {
  spawnSync("reg.exe", ["delete", key, "/f"], { stdio: "ignore" });
}

export function regSetRun(name: string, value: string): void {
  spawnSync("reg.exe", ["add", RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", value, "/f"], { stdio: "ignore" });
}

export function regDeleteRun(name: string): void {
  spawnSync("reg.exe", ["delete", RUN_KEY, "/v", name, "/f"], { stdio: "ignore" });
}

function uninstallEntries(): { key: string; uninstallString: string }[] {
  const result = queryRegistry(["query", UNINSTALL_KEY, "/s"]);
  if (result.status !== 0) return [];
  const entries: { key: string; uninstallString: string }[] = [];
  let current: string | null = null;
  for (const line of result.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("HKEY_")) {
      current = trimmed;
    } else if (current !== null && /^UninstallString\s+REG_/i.test(trimmed)) {
      entries.push({
        key: current,
        uninstallString: trimmed.replace(/^UninstallString\s+REG_\w+\s+/i, ""),
      });
    }
  }
  return entries;
}

/** Finds the uninstall registry entry for Kou, optionally only the one inside installDir. */
export function findKouUninstall(installDir?: string): string | null {
  for (const entry of uninstallEntries()) {
    const value = entry.uninstallString.toLowerCase();
    if (!value.includes("\\uninstall kou.exe")) continue;
    if (installDir === undefined || value.includes(installDir.toLowerCase())) return entry.key;
  }
  return null;
}

export function runInstaller(logPath: string): number | null {
  const result = spawnSync(installerPath, ["/S"], { encoding: "utf8", timeout: 300_000 });
  const log = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`;
  writeFileSync(logPath, log);
  return result.status;
}

export function runUninstaller(installDir: string): void {
  const uninstaller = join(installDir, "Uninstall Kou.exe");
  if (!existsSync(uninstaller)) return;
  spawnSync(uninstaller, ["/S"], { stdio: "ignore", timeout: 60_000 });
}

function powershell(script: string): string {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
  });
  return result.stdout.trim();
}

export function killInstalled(installDir: string): void {
  const dir = installDir.replace(/'/g, "''");
  powershell(
    `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${dir}', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
  );
}

export function installedProcessCount(installDir: string, image: string): number {
  const dir = installDir.replace(/'/g, "''");
  const out = powershell(
    `@(Get-CimInstance Win32_Process -Filter "Name='${image}'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${dir}', [StringComparison]::OrdinalIgnoreCase) }).Count`,
  );
  return Number.parseInt(out, 10) || 0;
}

export async function waitFor(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 300));
  }
  if (!predicate()) throw new Error(message);
}

export async function assertLocalPortFree(): Promise<void> {
  try {
    const response = await fetch("http://127.0.0.1:8788/health", { signal: AbortSignal.timeout(1500) });
    if (response.ok) {
      throw new Error("another Kou server is answering on 127.0.0.1:8788; quit it before running this test");
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("another Kou server")) throw error;
    // Nothing healthy is listening on the local port.
  }
}

export async function finishProvidersStep(page: Page): Promise<void> {
  const skip = page.getByRole("button", { name: "Continue without syncing" });
  await skip.waitFor({ state: "visible", timeout: 60_000 });
  await skip.click();
  await page.locator("#onboarding-provider").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Save and continue" }).click();

  // Point voice and memory at external endpoints so the install test never downloads models.
  await page.locator(".onboarding-screen .welcome-change").first().waitFor({ state: "visible", timeout: 60_000 });
  await page.locator(".onboarding-screen .welcome-change").first().click();
  await page.locator("#onboarding-voice-engine").selectOption("openai");
  await page.locator("#onboarding-voice-openai-url").fill("http://127.0.0.1:9/v1");
  await page.locator("#onboarding-voice-openai-model").fill("test-tts");
  await page.locator("#onboarding-voice-openai-voice").fill("alloy");
  await page.locator('input[name="onboarding-stt-provider"][value="openai"]').check({ force: true });
  await page.locator("#onboarding-stt-base-url").fill("http://127.0.0.1:9/v1");
  await page.locator("#onboarding-stt-model").fill("test-stt");
  await page.getByRole("button", { name: "Save voice settings" }).click();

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
