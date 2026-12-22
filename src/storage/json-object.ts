import { copyFileSync, readFileSync } from "node:fs";

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const raw = JSON.parse(text) as unknown;
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The stored object; empty when the file is missing, undefined when it exists but cannot be read. */
export function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const text = readText(path);
    return text === undefined ? {} : parseObject(text);
  } catch {
    return undefined;
  }
}

/** The object a write starts from. An invalid file is copied to `.invalid.bak` before it is replaced;
 *  one that cannot be read at all throws, so the write never happens. */
export function readJsonObjectToUpdate(path: string): Record<string, unknown> {
  const text = readText(path);
  if (text === undefined) return {};
  const current = parseObject(text);
  if (current === undefined) copyFileSync(path, `${path}.invalid.bak`);
  return current ?? {};
}
