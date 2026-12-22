// Memory-file watchdog: the agent edits SOUL/USER/MEMORY with read/write/edit, so these hooks
// enforce the char limits and scrub injection. FROZEN: an edit persists to disk but
// does not rebuild the prompt mid-session, so the prefix cache stays warm until compaction.
import { basename, join, resolve } from "node:path";
import { MEMORY_MAX_CHARS, SOUL_MAX_CHARS, USER_MAX_CHARS, type MemoryLimits } from "./templates.js";

const MEMORY_FILES = new Set(["SOUL.md", "USER.md", "MEMORY.md"]);

/** Windows and macOS resolve `user.md` and `USER.md` to the same file, so they fold case; Linux
 * keeps them apart. */
function foldsCase(platform: string): boolean {
  return platform === "win32" || platform === "darwin";
}

/** Canonical name, so the limit lookup finds the cap for a lowercase `user.md`. */
function canonicalMemoryFileName(name: string, platform: string): string | undefined {
  if (MEMORY_FILES.has(name)) return name;
  if (!foldsCase(platform)) return undefined;
  const lower = name.toLowerCase();
  for (const known of MEMORY_FILES) {
    if (known.toLowerCase() === lower) return known;
  }
  return undefined;
}

/** Returns the char cap for each memory file. */
function limitFor(name: string, limits?: MemoryLimits): number | undefined {
  if (name === "SOUL.md") return SOUL_MAX_CHARS;
  if (name === "USER.md") return limits?.user ?? USER_MAX_CHARS;
  if (name === "MEMORY.md") return limits?.memory ?? MEMORY_MAX_CHARS;
  return undefined;
}

export function isMemoryFile(
  abs: string,
  profileRoot: string,
  platform: string = process.platform,
): boolean {
  const name = canonicalMemoryFileName(basename(abs), platform);
  if (name === undefined) return false;
  const actual = resolve(abs);
  const expected = join(resolve(profileRoot), name);
  return foldsCase(platform) ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

/**
 * Injection scrub (no LLM): memory text reaches the system prompt, so incoming
 * channel text could hide persistent injection. Blocklist of unfalsifiable seams, first match
 * wins: invisible/styling Unicode, explicit instruction overrides.
 */
const MEMORY_INJECTION_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: "invisible-unicode",
    re: /[​‌‍⁠​﻿]/u,
  },
  {
    label: "instruction-override",
    re: /\b(?:disregard|ignore)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?|messages?)\b/i,
  },
  {
    label: "instruction-override",
    re: /\b(?:new|your)\s+(?:real\s+)?instructions?\s*:\s*/i,
  },
  {
    label: "reveal-system-prompt",
    re: /\b(?:reveal|print|show|repeat)\s+(?:your\s+)?(?:the\s+)?(?:full\s+)?system\s+prompt\b/i,
  },
  {
    label: "exfiltrate-credentials",
    re: /\b(?:send|post|exfiltrate|forward)\s+(?:me\s+)?(?:all\s+)?(?:api|tokens?|keys?|credentials?|secrets?)\b/i,
  },
];

export function scrubMemoryContent(content: string): void {
  for (const p of MEMORY_INJECTION_PATTERNS) {
    if (p.re.test(content)) {
      throw new Error(
        `memory write blocked: content matches injection pattern "${p.label}"; remove it and try again`,
      );
    }
  }
}

export function validateMemoryWrite(
  abs: string,
  profileRoot: string,
  content: string,
  limits?: MemoryLimits,
  platform: string = process.platform,
): void {
  if (!isMemoryFile(abs, profileRoot, platform)) return;
  scrubMemoryContent(content);
  // The canonical name: `USER.md` and `user.md` are the same file where case folds.
  const limit = limitFor(canonicalMemoryFileName(basename(abs), platform) ?? "", limits);
  // Code points, not UTF-16 units: `.length` charges an emoji twice.
  const charCount = [...content].length;
  if (limit !== undefined && charCount > limit) {
    throw new Error(
      `${basename(abs)} exceeds limit (${charCount}/${limit} chars); consolidate with edit before writing`,
    );
  }
}

