import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { splitModelId } from "../llm/provider.js";

/** Window assumed for a model that does not declare one. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** Late requests grow only into this cap: every step pays for the whole context and long
 * contexts answer worse. Windows up to the cap compact at four fifths of their own size. */
const MAX_CONTEXT_TOKENS = 260_000;

/** Tokens at which any conversation or run is summarized. */
export function compactionLimit(windowSize: number): number {
  return windowSize > MAX_CONTEXT_TOKENS ? MAX_CONTEXT_TOKENS : Math.floor(windowSize * 0.8);
}

export function normalizeWindow(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const intVal = Math.floor(n);
  return intVal > 0 ? intVal : undefined;
}

function readCatalogWindow(cwd: string, provider?: string): number | undefined {
  try {
    if (!provider) return undefined;
    const path = resolve(cwd, "providers.json");
    if (!existsSync(path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k.toLowerCase() !== provider) continue;
      if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
      const rec = v as Record<string, unknown>;
      return normalizeWindow(rec["contextWindow"] ?? rec["context_window"]);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

interface WindowOptions {
  model?: string;
  contextWindow?: unknown;
  cwd?: string;
}

export function resolveContextWindow(opts?: WindowOptions): number {
  try {
    const fromConfig = normalizeWindow(opts?.contextWindow);
    if (fromConfig !== undefined) return fromConfig;
    const { prefix } = splitModelId(opts?.model ?? "");
    const fromCatalog = readCatalogWindow(opts?.cwd ?? process.cwd(), prefix?.toLowerCase());
    if (fromCatalog !== undefined) return fromCatalog;
    return DEFAULT_CONTEXT_WINDOW;
  } catch {
    return DEFAULT_CONTEXT_WINDOW;
  }
}

export function healthyWindow(v: unknown): number {
  return normalizeWindow(v) ?? DEFAULT_CONTEXT_WINDOW;
}
