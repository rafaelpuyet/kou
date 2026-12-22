import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "../atomic.js";
import {
  buildGuidanceBlocks,
  buildRuntimeEnvironment,
  CLOSING_STANCE,
  MEMORY_BLOCK_TITLE,
  RUNTIME_ENVIRONMENT_END,
  RUNTIME_ENVIRONMENT_HEADING,
  renderMemoryBlock,
  USER_BLOCK_TITLE,
} from "../agent/guidance.js";
import {
  MEMORY_MAX_CHARS,
  MEMORY_TEMPLATE,
  SOUL_MAX_CHARS,
  SOUL_TEMPLATE,
  USER_MAX_CHARS,
  USER_TEMPLATE,
  type MemoryLimits,
} from "./templates.js";

const DEFAULT_MEMORY_DIR = "memory";

export interface MemoryOptions {
  memoryDir?: string;
}

/** Identity folder: SOUL.md, USER.md, MEMORY.md and the agenda. */
export function profileDir(dataDir: string): string {
  return join(resolve(dataDir), "profiles", "default");
}

/** Knowledge notes at the root plus `journal/<profile>/` inside; profiles sharing it share notes. */
export function memoryDirFor(dataDir: string, opts?: MemoryOptions): string {
  const configured = (opts?.memoryDir ?? "").trim();
  if (configured === "") return join(resolve(dataDir), DEFAULT_MEMORY_DIR);
  return resolve(dataDir, configured);
}

export function journalDirFor(dataDir: string, opts?: MemoryOptions): string {
  return join(memoryDirFor(dataDir, opts), "journal", "default");
}

export function soulPathFor(dataDir: string): string {
  return join(profileDir(dataDir), "SOUL.md");
}

export function userPathFor(dataDir: string): string {
  return join(profileDir(dataDir), "USER.md");
}

export function memoryPathFor(dataDir: string): string {
  return join(profileDir(dataDir), "MEMORY.md");
}

interface LoadResult {
  path: string;
  content: string;
  created: boolean;
  chars: number;
  maxChars: number;
  warnings: string[];
}

const DATE_RE = /\b(\d{2})-(\d{2})-(\d{4})\b/g;

/** True when `d-mo-y` is a real date: the platform normalizes overflow (Feb 29 → Mar 1), so
 * comparing the components catches it; 2000 seeds it, being a leap year, so 0-99 never remaps. */
function isRealDate(y: number, mo: number, d: number): boolean {
  const dt = new Date(Date.UTC(2000, mo - 1, d));
  dt.setUTCFullYear(y);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function validateDates(content: string): string[] {
  const warnings: string[] = [];
  for (const m of content.matchAll(DATE_RE)) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = Number(m[3]);
    if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(d)) continue;
    if (!isRealDate(y, mo, d)) {
      warnings.push(`invalid date: ${m[0]}`);
    }
  }
  return warnings;
}

/** By code point, not UTF-16 unit: `slice` could split an emoji's surrogate pair. */
function truncateContent(s: string, max: number): string {
  const chars = [...s];
  if (chars.length <= max) return s;
  const head = Math.floor(max * 0.4);
  const tail = Math.max(0, max - head);
  return `${chars.slice(0, head).join("")}\n…[truncated ${chars.length - max} chars]…\n${chars.slice(chars.length - tail).join("")}`;
}

async function loadOrSeed(abs: string, template: string, maxChars: number): Promise<LoadResult> {
  try {
    const raw = await readFile(abs, "utf-8");
    const warnings = validateDates(raw);
    const charCount = [...raw].length;
    const overLimit = charCount > maxChars;
    if (overLimit) {
      warnings.push(`exceeds character limit (${charCount}/${maxChars} chars)`);
    }
    return {
      path: abs,
      content: overLimit ? truncateContent(raw, maxChars) : raw,
      created: false,
      chars: charCount,
      maxChars,
      warnings,
    };
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code !== "ENOENT") throw err;
    await mkdir(resolve(abs, ".."), { recursive: true });
    await writeFileAtomic(abs, template);
    return {
      path: abs,
      content: template,
      created: true,
      chars: template.length,
      maxChars,
      warnings: [],
    };
  }
}

interface MemorySnapshot {
  soul: LoadResult;
  user: LoadResult;
  memory: LoadResult;
}

export async function loadMemorySnapshot(
  dataDir: string,
  _opts?: MemoryOptions,
  contextWindow?: number,
  limits?: MemoryLimits,
): Promise<MemorySnapshot> {
  const soul = await loadOrSeed(soulPathFor(dataDir), SOUL_TEMPLATE, SOUL_MAX_CHARS);
  const user = await loadOrSeed(userPathFor(dataDir), USER_TEMPLATE, limits?.user ?? USER_MAX_CHARS);
  const memory = await loadOrSeed(
    memoryPathFor(dataDir),
    MEMORY_TEMPLATE,
    limits?.memory ?? MEMORY_MAX_CHARS,
  );
  return { soul, user, memory };
}

export function buildSkillsIndex(items: Array<{ name?: string; description?: string }>): string {
  if (items.length === 0) return "";
  const lines = [
    "## Skills",
    "Scan the index when work needs a specialized method. Open the applicable entry with `skill` before acting " +
      "and use its current workflow and checks. Load format and configuration details when the task depends on them.",
    "",
    "<available_skills>",
  ];
  for (const item of items) {
    const name = item.name ?? "";
    const rawDesc = item.description ?? "";
    const desc = rawDesc.length > 60 ? `${rawDesc.slice(0, 57)}...` : rawDesc;
    lines.push(desc === "" ? `- ${name}` : `- ${name}: ${desc}`);
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

export function descriptionForIndex(declaredDesc?: string, content?: string): string {
  if (declaredDesc && declaredDesc.trim() !== "") {
    return declaredDesc.trim().replace(/\r?\n/g, " ");
  }
  if (!content) return "";
  const firstLine = content.split("\n").map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith("#"));
  return firstLine ?? "";
}

function sessionLine(name: string, id?: string): string {
  const label = id === undefined || id === "" ? `"${name}"` : `"${name}" (id \`${id}\`)`;
  return (
    `## Chat session\n\nYou are in the chat session ${label}. Every session is an independent chat with the same ` +
    "agent: same instructions, tools and shared memory; only the conversation is its own. Sessions do not talk " +
    "to each other; what you learn here reaches the others through shared memory, tasks, manual and the " +
    "searchable journal. Routines and notifications belong to one session; when creating one, bind it to the " +
    "right session (name or id)."
  );
}

export function buildSystemPrompt(parts: {
  soul: string;
  user: string;
  memory: string;
  skillsIndex?: string;
  project?: string;
  session?: string;
  sessionName?: string;
  model?: string;
  channel?: string;
  contextWindow?: number;
  profileDir?: string;
  memoryDir?: string;
  skillsDir?: string;
  skillsDirs?: readonly string[];
  dataDir?: string;
  scratchDir?: string;
  /** Registered tool names: the execution guidance is filtered to them. */
  tools?: readonly string[];
  /** Omit the MEMORY and USER PROFILE blocks (subagent: same prompt, no memory). */
  skipMemory?: boolean;
  memoryChars?: number;
  memoryMax?: number;
  userChars?: number;
  userMax?: number;
}): string {
  // Section order: identity and guidance (stable) first, then project context, then the
  // volatile skills/memory/user/profile/timestamp/env band last, so a prefix cache reuses it.
  const sections: string[] = [];
  sections.push(parts.soul.trim() || SOUL_TEMPLATE);
  sections.push(
    ...buildGuidanceBlocks({
      profileDir: parts.profileDir,
      memoryDir: parts.memoryDir,
      ...(parts.channel === undefined ? {} : { channel: parts.channel }),
      ...(parts.tools !== undefined ? { tools: parts.tools } : {}),
    }),
  );
  if (parts.project && parts.project.trim() !== "") {
    sections.push(
      "# Project Context\n\nThe following project context files have been loaded and should be followed:\n\n" +
        parts.project.trim(),
    );
  }
  if (parts.skillsIndex && (parts.tools === undefined || parts.tools.includes("skill"))) sections.push(parts.skillsIndex.trim());
  if (parts.skipMemory !== true) {
    const memBlock = renderMemoryBlock(
      MEMORY_BLOCK_TITLE,
      parts.memory,
      parts.memoryChars ?? parts.memory.length,
      parts.memoryMax ?? MEMORY_MAX_CHARS,
    );
    if (memBlock) sections.push(memBlock);
    const userBlock = renderMemoryBlock(
      USER_BLOCK_TITLE,
      parts.user,
      parts.userChars ?? parts.user.length,
      parts.userMax ?? USER_MAX_CHARS,
    );
    if (userBlock) sections.push(userBlock);
  }
  if (parts.sessionName !== undefined && parts.sessionName.trim() !== "") {
    sections.push(sessionLine(parts.sessionName.trim(), parts.session));
  }
  const meta: string[] = [];
  if (parts.session) meta.push(`Session ID: ${parts.session}`);
  if (parts.model) meta.push(`Model: ${parts.model}`);
  if (parts.channel) meta.push(`Platform: ${parts.channel}`);
  if (meta.length > 0) sections.push(meta.join("\n"));
  // Before CLOSING_STANCE, so the stance is the very last thing the model reads.
  sections.push(
    `${RUNTIME_ENVIRONMENT_HEADING}\n\n${buildRuntimeEnvironment(parts.scratchDir, {
      ...(parts.dataDir === undefined ? {} : { dataDir: parts.dataDir }),
      ...(parts.skillsDirs === undefined ? {} : { skillsDirs: parts.skillsDirs }),
    })}\n\n${RUNTIME_ENVIRONMENT_END}`,
  );
  sections.push(CLOSING_STANCE);
  return sections.join("\n\n");
}


