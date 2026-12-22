import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildSystemPrompt, loadMemorySnapshot, memoryDirFor, profileDir } from "../memory/loader.js";
import { resolveContextWindow } from "../session/compaction.js";
import { getSession } from "../session/sessions.js";
import { loadSkillsIndex } from "./skills-text.js";
import { primarySkillDir, skillDirsOf, type SkillsPath } from "../skills/locate.js";

interface SystemOptions {
  dataDir: string;
  agentId: string;
  skillsDir: SkillsPath;
  cwd?: string;
  session?: string;
  /** Chat session name; resolved from the registry by agentId when omitted. */
  sessionName?: string;
  model?: string;
  channel?: string;
  /** Context window in tokens: scales the SOUL cap. */
  contextWindow?: number;
  /** Memory folder (config.memoryDir); two profiles sharing it share knowledge. */
  memoryDir?: string;
  /** Registered tool names: the execution guidance only names tools that exist. */
  tools?: readonly string[];
  memoryLimits?: { user?: number; memory?: number };
  /** Rebuild even if a cached one exists (e.g. the reviewer wants current data). Never touches
   * the frozen cache: a one-off rebuild must not become the prompt the turn path serves. */
  fresh?: boolean;
  /** Skip project context (AGENTS.md). Scheduled runs have no project context. */
  skipProject?: boolean;
  /** Skip the MEMORY and USER PROFILE blocks: a subagent gets no user memory. */
  skipMemory?: boolean;
  scratchDir?: string;
  /** Bypass the frozen-prompt cache: always rebuild, never store. For scheduled runs. */
  noCache?: boolean;
}

interface FrozenSystem {
  system: string;
  fromCache: boolean;
}

interface SystemEntry {
  inputs: string;
  system: string;
  session: string;
  sessionName: string;
}

// In-memory cache by session, deliberately without eviction: the key space is the profile's chat
// session plus ephemeral run-scope ids (tens of KB), and scheduled runs bypass it (`noCache`).
// An LRU only becomes worth writing if session ids ever turn per-conversation.
const frozenSystems = new Map<string, SystemEntry>();

function systemKey(dataDir: string, agentId: string): string {
  return `${resolve(dataDir)}\0${agentId}`;
}

function entryKey(dataDir: string, agentId: string, model: string, channel: string, contextWindow: number): string {
  return `${systemKey(dataDir, agentId)}\0${model}\0${channel}\0${contextWindow}`;
}

export function invalidateFrozenSystem(dataDir: string, agentId?: string): void {
  const prefix = agentId === undefined ? systemKey(dataDir, "") : `${systemKey(dataDir, agentId)}\0`;
  for (const key of frozenSystems.keys()) if (key.startsWith(prefix)) frozenSystems.delete(key);
}

/** Loads AGENTS.md as project context. Never throws. */
async function loadProjectContext(cwd = process.cwd()): Promise<string> {
  try {
    const content = await readFile(join(resolve(cwd), "AGENTS.md"), "utf-8");
    return content.trim() === "" ? "" : content;
  } catch {
    return "";
  }
}

export async function getFrozenSystem(opts: SystemOptions): Promise<FrozenSystem> {
  const session = opts.session ?? opts.agentId;
  const model = opts.model ?? "";
  const channel = opts.channel ?? "internal";
  const contextWindow = opts.contextWindow ?? resolveContextWindow({ model });
  const key = entryKey(opts.dataDir, opts.agentId, model, channel, contextWindow);
  // A variant prompt (no project, no memory) must never touch the per-session cache, which holds the full prompt.
  const bypassCache = opts.noCache === true || opts.skipProject === true || opts.skipMemory === true;
  const memOpts = {
    ...(opts.memoryDir !== undefined ? { memoryDir: opts.memoryDir } : {}),
  };
  // An ephemeral run id (routine, subagent) is not a registered session: no session block.
  const sessionName = opts.sessionName ?? getSession(opts.dataDir, opts.agentId)?.name ?? "";
  const inputs = JSON.stringify([opts.memoryDir, opts.skillsDir, opts.tools, opts.memoryLimits, opts.cwd, opts.scratchDir, sessionName]);
  const prev = frozenSystems.get(key);
  if (
    !bypassCache &&
    opts.fresh !== true &&
    prev !== undefined &&
    prev.inputs === inputs &&
    prev.session === session &&
    prev.sessionName === sessionName
  ) {
    return { system: prev.system, fromCache: true };
  }
  const mem = await loadMemorySnapshot(opts.dataDir, memOpts, contextWindow, opts.memoryLimits);
  const [skillsIndex, project] = await Promise.all([
    loadSkillsIndex(opts.skillsDir),
    opts.skipProject === true ? Promise.resolve("") : loadProjectContext(opts.cwd ?? process.cwd()),
  ]);
  const scratchDir = opts.scratchDir ?? join(resolve(opts.dataDir), "scratch");
  await mkdir(scratchDir, { recursive: true }).catch(() => {});
  const system = buildSystemPrompt({
    soul: mem.soul.content,
    user: mem.user.content,
    memory: mem.memory.content,
    memoryChars: mem.memory.chars,
    memoryMax: mem.memory.maxChars,
    userChars: mem.user.chars,
    userMax: mem.user.maxChars,
    memoryDir: memoryDirFor(opts.dataDir, memOpts),
    profileDir: profileDir(opts.dataDir),
    skillsDir: primarySkillDir(opts.skillsDir),
    skillsDirs: skillDirsOf(opts.skillsDir),
    dataDir: opts.dataDir,
    scratchDir,
    ...(skillsIndex === "" ? {} : { skillsIndex }),
    ...(project === "" ? {} : { project }),
    session,
    ...(sessionName === "" ? {} : { sessionName }),
    model,
    channel,
    contextWindow,
    ...(opts.tools === undefined ? {} : { tools: opts.tools }),
    ...(opts.skipMemory === undefined ? {} : { skipMemory: opts.skipMemory }),
  });
  if (!bypassCache && opts.fresh !== true) {
    frozenSystems.set(key, { inputs, system, session, sessionName });
  }
  return { system, fromCache: false };
}
