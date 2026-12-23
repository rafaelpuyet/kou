// Desktop updater: reads the release manifest, downloads and verifies the update payload in
// the background, and swaps the bundled app and server in place while keeping the window open.
// Any failure during apply restores the previous folders and restarts the old server.
import { spawn } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateStatus } from "../shared/update";

export const DEFAULT_UPDATE_FEED_URL =
  "https://updates.kouagent.dev/latest/download/kou-update.json";

export const UPDATE_PUBLIC_KEY = "9Gs8/SglZhtmk3SJQ8Z/0Owsaeyl9WbbM7rIYqY0zFg=";
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

export function verifySignature(raw: unknown, publicKeyBase64 = UPDATE_PUBLIC_KEY): boolean {
  if (!raw || typeof raw !== "object") return false;
  const record = raw as Record<string, unknown>;
  const signature = record["signature"];
  if (typeof signature !== "string" || signature === "") return false;
  const { signature: _ignored, ...unsigned } = record;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI, Buffer.from(publicKeyBase64, "base64")]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(JSON.stringify(unsigned)), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export const DEFAULT_TTL_MS = 15 * 60 * 1000;
export const FEED_TIMEOUT_MS = 10_000;
export const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export interface UpdateAsset {
  file: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  version: string;
  notes?: string;
  desktop?: UpdateAsset;
}

export interface UpdaterHooks {
  stopServer: (rollback?: boolean) => Promise<void>;
  startServer: () => Promise<boolean>;
  /** Resolves once the local server has no turn in progress. */
  waitForIdle?: () => Promise<void>;
  /** Replaces the running main code with the swapped folder's, before its server starts. */
  loadRuntime?: () => Promise<void>;
  /** Goes back to the main code that was running before `loadRuntime`. */
  restoreRuntime?: () => Promise<void>;
  reloadRenderer: () => void;
}

export interface UpdaterOptions {
  version: string;
  userDataDir: string;
  /** `resources` folder that holds `app` and `server`; null outside a packaged install. */
  resourcesDir: string | null;
  /** Server data folder shared with the local server for the Android update bridge. */
  dataDir: string | null;
  feedUrl?: string;
  /** Base64 raw Ed25519 public key; defaults to the embedded release key. */
  updatePublicKey?: string;
  fetchImpl?: typeof fetch;
  hooks?: UpdaterHooks;
  extract?: (zip: string, dest: string) => void | Promise<void>;
  now?: () => number;
  ttlMs?: number;
  onStatus?: (status: UpdateStatus) => void;
}

export function compareVersions(a: string, b: string): number {
  const parts = (value: string): number[] =>
    value
      .trim()
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map((part) => {
        const parsed = Number.parseInt(part, 10);
        return Number.isFinite(parsed) ? parsed : 0;
      });
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function parseManifest(raw: unknown): UpdateManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const version = value["version"];
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  const notes = typeof value["notes"] === "string" && value["notes"] !== "" ? value["notes"] : undefined;
  let desktop: UpdateAsset | undefined;
  const asset = value["desktop"];
  if (asset && typeof asset === "object") {
    const record = asset as Record<string, unknown>;
    const file = record["file"];
    const sha256 = record["sha256"];
    const size = record["size"];
    if (
      typeof file === "string" &&
      file !== "" &&
      typeof sha256 === "string" &&
      /^[a-f0-9]{64}$/i.test(sha256) &&
      typeof size === "number" &&
      Number.isInteger(size) &&
      size >= 0
    ) {
      desktop = { file, sha256: sha256.toLowerCase(), size };
    }
  }
  return {
    version,
    ...(notes !== undefined ? { notes } : {}),
    ...(desktop !== undefined ? { desktop } : {}),
  };
}

export async function extractZip(zip: string, dest: string): Promise<void> {
  mkdirSync(dest, { recursive: true });
  const bundledTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const tarCommand = existsSync(bundledTar) ? bundledTar : "tar";
  const code = await new Promise<number | null>((done, reject) => {
    const tar = spawn(tarCommand, ["-xf", zip, "-C", dest], { stdio: "ignore", windowsHide: true });
    tar.once("error", reject);
    tar.once("exit", done);
  });
  if (code !== 0) throw new Error("The update package could not be extracted.");
}

/** Waits until the local server reports no turn in progress; an unreachable server has none. */
export async function waitForServerIdle(dataDir: string, baseUrl: string): Promise<void> {
  for (;;) {
    try {
      const token = readFileSync(join(dataDir, "push", "host-admin.token"), "utf8").trim();
      const response = await fetch(`${baseUrl}/update`, {
        headers: { "x-kou-host-token": token },
        signal: AbortSignal.timeout(15_000),
      });
      if (((await response.json()) as UpdateStatus).busy !== true) return;
    } catch {
      return;
    }
    await new Promise((resume) => setTimeout(resume, 500));
  }
}

/** Writes the update status where the local server reads it for `/update` (Android button). */
export function writeBridgeStatus(dataDir: string, status: UpdateStatus): void {
  const dir = join(dataDir, "update");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "status.json"), JSON.stringify(status));
}
