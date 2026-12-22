// SQLite session store (node:sqlite): transcript + cursor + summary + events in
// <dataDir>/kou.db. Migrates legacy JSONL once.
import type { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "../atomic.js";
import { withDb } from "../storage/database.js";
export { withDb };

export type TranscriptRole = "system" | "user" | "assistant" | "tool";

export interface TranscriptMessage {
  role: TranscriptRole;
  content: string;
  name?: string;
  at?: string;
  journalSource?: { agent: string; id: number };
  /** Original JSON for exact replay (tool_calls, tool results); absent when text-only. */
  raw?: string;
}

export interface SessionMeta {
  /** Index of the first transcript entry no longer in the prompt. */
  cursor: number;
}

// A profile has one conversation (`kou`); `:` stays legal for ephemeral/legacy ids.
const SEGMENT_RE = /^[A-Za-z0-9_:-]{1,120}$/;
const VALID_ROLES: ReadonlySet<string> = new Set(["system", "user", "assistant", "tool"]);

/** Migration marker for JSONL -> SQLite (idempotency). */
const MIGRATION_MARKER = ".sqlite-migration-ok";

export function assertSegment(value: string, label: string): void {
  if (!SEGMENT_RE.test(value)) {
    throw new Error(`invalid segment in ${label}: ${JSON.stringify(value)}`);
  }
}

function transcriptPathFor(dir: string): string {
  return join(dir, "transcript.jsonl");
}

function metaPathFor(dir: string): string {
  return join(dir, "meta.json");
}

function summaryPathFor(dir: string): string {
  return join(dir, "summary.md");
}

export function defaultMeta(): SessionMeta {
  return { cursor: 0 };
}

export function normalizeMeta(raw: unknown): SessionMeta {
  const base = defaultMeta();
  if (typeof raw !== "object" || raw === null) return base;
  const r = raw as Record<string, unknown>;
  const cursor = typeof r["cursor"] === "number" && Number.isInteger(r["cursor"]) && (r["cursor"] as number) >= 0
    ? (r["cursor"] as number)
    : 0;
  return { cursor };
}

function parseLogLine(line: string): TranscriptMessage | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    if (!VALID_ROLES.has(String(raw["role"]))) return null;
    if (typeof raw["content"] !== "string") return null;
    const msg: TranscriptMessage = {
      role: raw["role"] as TranscriptRole,
      content: raw["content"] as string,
    };
    if (typeof raw["name"] === "string") msg.name = raw["name"] as string;
    if (typeof raw["at"] === "string") msg.at = raw["at"] as string;
    if (typeof raw["raw"] === "string") msg.raw = raw["raw"] as string;
    return msg;
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf-8");
    return true;
  } catch {
    return false;
  }
}

interface MigrationResult {
  agents: string[];
  messages: number;
}

/** Migrates legacy JSONL -> SQLite once (idempotent via marker). */
export async function migrateLegacy(dataDir: string): Promise<MigrationResult> {
  const base = resolve(dataDir);
  const marker = join(base, MIGRATION_MARKER);
  if (await exists(marker)) {
    return { agents: [], messages: 0 };
  }
  const byAgent = new Map<string, { dir: string }>();
  const sessions = join(base, "sessions");

  try {
    for (const ent of await readdir(sessions, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const d1 = join(sessions, ent.name);
      byAgent.set(ent.name, { dir: d1 });
      for (const sub of await readdir(d1, { withFileTypes: true })) {
        if (sub.isDirectory()) byAgent.set(sub.name, { dir: join(d1, sub.name) });
      }
    }
  } catch {
    // directory does not exist
  }

  let totalMessages = 0;
  const agents: string[] = [];
  for (const [agent, { dir }] of [...byAgent].sort()) {
    if (!SEGMENT_RE.test(agent)) continue;
    let imported = 0;
    let hadData = false;
    try {
      const raw = await readFile(transcriptPathFor(dir), "utf-8");
      const msgs: TranscriptMessage[] = [];
      for (const line of raw.split("\n")) {
        const m = parseLogLine(line);
        if (m) msgs.push(m);
      }
      // Time order and STABLE: entries sharing a second (`at` granularity) keep their file order.
      msgs.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
      if (msgs.length > 0) {
        hadData = true;
        withDb(dataDir, (db) => {
          const count = (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE agent = ?").get(agent) as { n: number }).n;
          if (count === 0) {
            const ins = db.prepare(
              "INSERT INTO messages(agent, role, content, name, at, raw) VALUES(?, ?, ?, ?, ?, ?)",
            );
            for (const m of msgs) {
              ins.run(agent, m.role, m.content, m.name ?? null, m.at ?? new Date(0).toISOString(), m.raw ?? null);
            }
            imported = msgs.length;
          }
        });
      }
    } catch {
      // no transcript
    }
    try {
      const meta = normalizeMeta(JSON.parse(await readFile(metaPathFor(dir), "utf-8")) as unknown);
      hadData = true;
      withDb(dataDir, (db) => {
        db.prepare(
          `INSERT INTO meta(agent, cursor) VALUES(?, ?)
           ON CONFLICT(agent) DO UPDATE SET cursor = MAX(meta.cursor, excluded.cursor)`,
        ).run(agent, meta.cursor);
      });
    } catch {
      // no meta
    }
    try {
      const body = await readFile(summaryPathFor(dir), "utf-8");
      if (body.trim() !== "") {
        hadData = true;
        withDb(dataDir, (db) => {
          db.prepare(
            "INSERT INTO summaries(agent, body) VALUES(?, ?) ON CONFLICT(agent) DO NOTHING",
          ).run(agent, body);
        });
      }
    } catch {
      // no summary
    }
    totalMessages += imported;
    if (imported > 0 || hadData) agents.push(agent);
  }
  await mkdir(base, { recursive: true });
  await writeFileAtomic(marker, `${new Date().toISOString()} agents=${agents.join(",")}\n`);
  return {
    agents,
    messages: totalMessages,
  };
}

/** Id of the conversation that existed before sessions: migrated as the first default session. */
export const LEGACY_SESSION_ID = "kou";

/** Work that outlives its chat must not bring the deleted content back. Subagent and routine
 *  transcripts use other ids and are kept. */
export function isDeletedChat(db: DatabaseSync, id: string): boolean {
  if (id !== LEGACY_SESSION_ID && !/^s[0-9a-f]{24}$/.test(id)) return false;
  return db.prepare("SELECT 1 FROM sessions LIMIT 1").get() !== undefined
    && db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(id) === undefined;
}

export function insertMessages(db: DatabaseSync, agentId: string, messages: TranscriptMessage[]): void {
  for (const m of messages) {
    if (!VALID_ROLES.has(m.role)) throw new Error(`invalid role: ${JSON.stringify(m.role)}`);
    if (typeof m.content !== "string") throw new Error("content must be string");
  }
  if (isDeletedChat(db, agentId)) return;
  const now = new Date().toISOString();
  const ins = db.prepare(
    "INSERT INTO messages(agent, role, content, name, at, raw) VALUES(?, ?, ?, ?, ?, ?)",
  );
  for (const m of messages) {
    ins.run(agentId, m.role, m.content, m.name ?? null, m.at ?? now, m.raw ?? null);
  }
  db.prepare("INSERT INTO meta(agent) VALUES(?) ON CONFLICT(agent) DO NOTHING").run(agentId);
}
