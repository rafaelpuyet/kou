import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { log } from "../logger.js";

/** A profile has exactly ONE chat conversation: everything the user says and every reply
 * lives in this transcript, whatever channel carried it. */
export const CHAT_SESSION_ID = "kou";

/** Label for a scheduled run: same profile, a throwaway session that is never stored. */
export const EPHEMERAL_SESSION_ID = "kou:ephemeral";

export function readRawConfigSync(cwd = process.cwd()): unknown {
  try {
    return JSON.parse(readFileSync(join(resolve(cwd), "kou.config.json"), "utf-8")) as unknown;
  } catch {
    return {};
  }
}

export function apiKeyStatus(apiKey: string): string {
  return apiKey.trim() === "" ? "empty" : "set (redacted)";
}

export const NO_MODEL_CONFIGURED = "No model configured";

/**
 * Builds an optional search lane (embeddings, reranker) so a config typo cannot abort boot:
 * an invalid lane falls back to its absent mode. `null` = absent.
 */
export function safeLane<T>(lane: string, build: () => T | null): T | null {
  try {
    return build();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`[${lane}] disabled: ${reason} (continuing without it)`);
    return null;
  }
}
