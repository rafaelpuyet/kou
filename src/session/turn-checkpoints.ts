// Durable checkpoint of a model run in flight (chat turn or subagent worker). A clean cut
// (a new message, a provider failure) clears it; the process dying leaves it for the
// next boot, which resumes the run from the last model call and its unanswered tool calls.
import type { ModelMessage } from "ai";
import { withDb } from "./store.js";
import type { SavedCall } from "../llm/resume.js";

export type TurnOwner = "chat" | "subagent";

export interface TurnDeliveryFlags {
  used: boolean;
  silent: boolean;
  attempted?: boolean;
}

export interface TurnCheckpoint {
  version: 1;
  turnId: string;
  owner: TurnOwner;
  /** Transcript/session key: a chat session id or a subagent's `session-<id>`. */
  sessionId: string;
  channel: string;
  user: string;
  id: string;
  text: string;
  messageId?: number;
  replyTo?: number;
  replyContent?: string;
  todo?: { id: string; title: string; due?: string };
  name?: string;
  userMessageStored: boolean;
  messages?: ModelMessage[];
  calls: SavedCall[];
  delivery?: TurnDeliveryFlags;
}

/** What the loop reports while it runs, so the checkpoint follows the work. */
export interface TurnCheckpointSink {
  modelCall(messages: ModelMessage[]): void;
  toolStart(call: { toolCallId: string; toolName: string; input: unknown }): void;
  toolEnd(output: { toolCallId: string; type: string; output?: unknown; error?: unknown }): void;
  delivery(flags: TurnDeliveryFlags): void;
  /** Pauses the checkpoint while waiting on a person (approval); `arm` resumes it. */
  disarm(): void;
  arm(): void;
}

export interface TurnCheckpointStore {
  save(state: TurnCheckpoint): void;
  clear(sessionId: string, turnId?: string): void;
  list(owner: TurnOwner): TurnCheckpoint[];
}

function parseState(raw: string): TurnCheckpoint | undefined {
  try {
    const parsed = JSON.parse(raw) as TurnCheckpoint;
    if (parsed === null || typeof parsed !== "object" || parsed.version !== 1) return undefined;
    if (typeof parsed.turnId !== "string" || typeof parsed.sessionId !== "string") return undefined;
    if (!Array.isArray(parsed.calls)) parsed.calls = [];
    return parsed;
  } catch {
    return undefined;
  }
}

/** Owns one turn's checkpoint row; pauses it during approvals and stops it on a clean cut. */
export class TurnCheckpointController implements TurnCheckpointSink {
  private armed = true;
  private stopped = false;
  private started = false;

  constructor(
    private readonly store: TurnCheckpointStore,
    private readonly state: TurnCheckpoint,
  ) {}

  get turnId(): string {
    return this.state.turnId;
  }

  /** A checkpoint loaded from a previous process is already running. */
  markResumed(): void {
    this.started = true;
  }

  start(): void {
    if (this.stopped) return;
    this.started = true;
    this.save();
  }

  private save(): void {
    if (this.stopped || !this.armed || !this.started) return;
    this.store.save(this.state);
  }

  modelCall(messages: ModelMessage[]): void {
    this.state.messages = messages;
    this.state.calls = [];
    this.save();
  }

  toolStart(call: { toolCallId: string; toolName: string; input: unknown }): void {
    this.state.calls.push({ id: call.toolCallId, name: call.toolName, input: call.input });
    this.save();
  }

  toolEnd(output: { toolCallId: string; type: string; output?: unknown; error?: unknown }): void {
    const call = this.state.calls.find((item) => item.id === output.toolCallId);
    if (call === undefined) return;
    if (output.type === "tool-error") call.error = output.error instanceof Error ? output.error.message : String(output.error);
    else call.result = output.output ?? null;
    this.save();
  }

  delivery(flags: TurnDeliveryFlags): void {
    this.state.delivery = {
      used: flags.used,
      silent: flags.silent,
      ...(flags.attempted === true ? { attempted: true } : {}),
    };
    this.save();
  }

  disarm(): void {
    if (this.stopped) return;
    this.armed = false;
    this.store.clear(this.state.sessionId, this.state.turnId);
  }

  arm(): void {
    if (this.stopped) return;
    this.armed = true;
    if (this.started) this.save();
  }

  /** Clean cut: the turn must not come back. */
  stop(): void {
    this.stopped = true;
    this.armed = false;
    this.store.clear(this.state.sessionId, this.state.turnId);
  }

  /** Shutdown: stop writing but leave the row for the next boot. */
  keepForResume(): void {
    this.stopped = true;
    this.armed = false;
  }

  clear(): void {
    this.store.clear(this.state.sessionId, this.state.turnId);
  }
}

/** SQLite-backed store in `kou.db`. A save never overwrites a newer turn's checkpoint. */
export function createTurnCheckpointStore(dataDir: string): TurnCheckpointStore {
  return {
    save(state) {
      withDb(dataDir, (db) => {
        db.prepare(
          "INSERT INTO turn_checkpoints(session_id, turn_id, owner, state, updated_at) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT(session_id) DO UPDATE SET turn_id = excluded.turn_id, owner = excluded.owner, " +
            "state = excluded.state, updated_at = excluded.updated_at " +
            "WHERE turn_checkpoints.turn_id = excluded.turn_id",
        ).run(state.sessionId, state.turnId, state.owner, JSON.stringify(state), new Date().toISOString());
      });
    },
    clear(sessionId, turnId) {
      withDb(dataDir, (db) => {
        if (turnId === undefined) {
          db.prepare("DELETE FROM turn_checkpoints WHERE session_id = ?").run(sessionId);
        } else {
          db.prepare("DELETE FROM turn_checkpoints WHERE session_id = ? AND turn_id = ?").run(sessionId, turnId);
        }
      });
    },
    list(owner) {
      return withDb(dataDir, (db) => {
        const rows = db
          .prepare("SELECT state FROM turn_checkpoints WHERE owner = ? ORDER BY rowid")
          .all(owner) as Array<{ state: string }>;
        return rows.flatMap((row) => {
          const state = parseState(row.state);
          return state === undefined ? [] : [state];
        });
      });
    },
  };
}

/** Turn ids with a checkpoint, read before the push queue decides which open turns failed. */
export function activeTurnIds(dataDir: string): Set<string> {
  try {
    return withDb(dataDir, (db) => {
      const rows = db
        .prepare("SELECT turn_id FROM turn_checkpoints WHERE owner = 'chat'")
        .all() as Array<{ turn_id: string }>;
      return new Set(rows.map((row) => row.turn_id));
    });
  } catch {
    return new Set();
  }
}

export function clearTurnCheckpoint(dataDir: string, sessionId: string, turnId?: string): void {
  createTurnCheckpointStore(dataDir).clear(sessionId, turnId);
}

/** Loads a subagent worker checkpoint (owner `subagent`) by its transcript key. */
export function loadSubagentCheckpoint(dataDir: string, agentId: string): TurnCheckpoint | undefined {
  try {
    return withDb(dataDir, (db) => {
      const row = db
        .prepare("SELECT state FROM turn_checkpoints WHERE session_id = ? AND owner = 'subagent'")
        .get(agentId) as { state: string } | undefined;
      return row === undefined ? undefined : parseState(row.state);
    });
  } catch {
    return undefined;
  }
}
