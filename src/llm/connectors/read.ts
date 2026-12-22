// Read helpers for connectors: read a file from the machine without breaking anything and translate
// an expiry to the format the app shows.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The first existing file from a list of paths relative to home. */
export function firstExisting(home: string, relatives: readonly string[]): string | null {
  for (const relative of relatives) {
    const path = join(home, relative);
    if (existsSync(path)) return path;
  }
  return null;
}

/** The file's JSON, or `undefined` if unreadable or not an object. */
export function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** A JWT token's expiry, in ISO. `undefined` if unreadable. */
export function jwtExpiry(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" ? new Date(payload.exp * 1000).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

/** A non-empty trimmed string from the object. */
export function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
