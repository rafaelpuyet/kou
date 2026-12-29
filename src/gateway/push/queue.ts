import type { ApprovalReasonCode, CallItem, NoticeCode, PaymentResult, ProgressOutcome, TextParams } from "@kou/protocol";
import { randomUUID } from "node:crypto";
import { EventStore, insertEvent, query, related, sessionScope } from "./event-store.js";
import { isRetiredDraftApproval } from "./events.js";
import type { ApprovalRecovery } from "../../tools/context/context.js";
import type { ApprovalDesign } from "../../view/designer/designer.js";
import type { VaultUse } from "../../vault/use.js";
import type { ApprovalAnswer } from "../../tools/policy.js";
import type { TurnStatus } from "../channel.js";
import type { CallOrigin } from "../call/invites.js";
import type { TurnErrorAction, TurnErrorCode } from "../turn-error.js";

// Event log the phone pulls from. A notification is only a knock: the truth is here, with a
// cursor, so a lost knock costs nothing.

export type PushOption = { id: "once" | "no"; text: string };
export type QuestionResolution = { answer?: string; expired?: true };

export type CallTurn =
  | { role: "user" | "assistant"; text: string; at: number }
  | { role: "tool"; text: string; tool: string; detail: string; at: number };

export interface PushAttachment {
  path: string;
  mime: string;
  name: string;
  bytes?: number;
}

export interface PushTodo {
  id: string;
  title: string;
  due?: string;
}

export type PushEvent = {
  /** Call during which it was sent; a call event carries its own. */
  callId?: string;
} & (
  | {
      id: number;
      kind: "message";
      at: number;
      sessionId?: string;
      text: string;
      replyTo?: number;
      buttons?: Array<{ text: string; callback_data: string }>;
      /** A single attachment: the usual case, and what old apps read. */
      attachment?: PushAttachment;
      /** Several attachments in one message: a photo strip arrives as a gallery. */
      attachments?: PushAttachment[];
    }
  | {
      id: number;
      kind: "notice";
      at: number;
      sessionId?: string;
      text: string;
      code?: NoticeCode;
      params?: TextParams;
    }
  | ({ id: number; kind: "call-request"; at: number; sessionId?: string; callId: string; reason: string; expiresAt: number } & CallOrigin)
  | { id: number; kind: "call-live"; at: number; sessionId?: string; callId: string }
  | { id: number; kind: "call-request-done"; at: number; sessionId?: string; callId: string; answered: boolean }
  | {
      id: number;
      kind: "error";
      at: number;
      sessionId?: string;
      code: TurnErrorCode;
      message: string;
      retryable: boolean;
      profileFailure?: boolean;
      actions: TurnErrorAction[];
      userMessageId?: number;
    }
  | { id: number; kind: "retry"; at: number; sessionId?: string; userMessageId: number; errorId?: number }
  | { id: number; kind: "user"; literalText?: true; clarificationId?: number; at: number; sessionId?: string; text: string; replyTo?: number; todo?: PushTodo; attachment?: PushAttachment; attachments?: PushAttachment[]; uploadId?: string; deliveryHash?: string }
  /** What became of a payment, told after its notice. The last one counts. */
  | { id: number; kind: "payment"; at: number; sessionId?: string; noticeId: number; result: PaymentResult; reason?: string }
  | { id: number; kind: "reaction"; at: number; sessionId?: string; messageId: number; emoji: string }
  | { id: number; kind: "progress"; outcome?: ProgressOutcome; at: number; sessionId?: string; tool: string; detail: string }
  | {
      id: number;
      kind: "subagents";
      at: number;
      sessionId?: string;
      active: number;
      items: Array<{ id: string; name: string }>;
    }
  | { id: number; kind: "sessions-changed"; at: number; sessionId?: string }
  | { id: number; kind: "read"; at: number; sessionId?: string; through: number }
  | ({ id: number; kind: "turn-status"; at: number; sessionId?: string } & TurnStatus)
  | {
      id: number;
      kind: "approval";
      at: number;
      sessionId?: string;
      requestId: string;
      text: string;
      options: PushOption[];
      expiresAt: number;
      /** Server nonce the phone signs; only present when the approval requires it. */
      challenge?: string;
      requiresSignature?: boolean;
      /** A vault fill: the owner enters the PIN to approve it. */
      requiresVaultUnlock?: boolean;
      tool?: string;
      args?: unknown;
      recovery?: ApprovalRecovery;
      reasonCode?: ApprovalReasonCode;
      reasonParams?: TextParams;
      preview?: string;
      /** The arguments as valid JSON, only when they say more than `preview`. */
      details?: string;
      /** Even `details` leaves something out, and the person has to know. */
      detailsShortened?: boolean;
      /** What is left out includes recipients. */
      recipientsShortened?: boolean;
      /** A card is being drawn; `approval-design` says when it is over. */
      designing?: true;
      vault?: VaultUse;
    }
  | { id: number; kind: "approval-design"; at: number; sessionId?: string; requestId: string; card?: ApprovalDesign }
  | { id: number; kind: "approval-done"; at: number; sessionId?: string; requestId: string; side: ApprovalAnswer; reason?: string }
  | { id: number; kind: "question"; at: number; sessionId?: string; question: string; options: readonly string[]; questions?: import("../../tools/ask-user.js").AskQuestion["questions"]; expiresAt?: number }
  | ({ id: number; kind: "question-done"; at: number; sessionId?: string; questionId: number } & QuestionResolution)
  | { id: number; kind: "handoff"; at: number; sessionId?: string; handoffId: string; message: string; expiresAt: number }
  | {
      id: number;
      kind: "handoff-done";
      at: number;
      sessionId?: string;
      handoffId: string;
      status: "confirmed" | "expired" | "cancelled";
    }
  | {
      id: number;
      kind: "view";
      at: number;
      sessionId?: string;
      viewId: string;
      title: string;
      code: string;
      format: "html" | "svg";
    }
  | ({
      id: number;
      kind: "call";
      at: number;
      sessionId?: string;
      callId?: string;
      audio?: "ready" | "incomplete";
      ending?: "hangup" | "interrupted" | "unanswered";
      startedAt?: number;
      durationSeconds: number;
      turns: CallTurn[];
      items?: CallItem[];
    } & Partial<CallOrigin>));

const CALL_ITEMS: ReadonlySet<string> = new Set<CallItem["kind"]>(["message", "view", "approval", "handoff", "progress"]);

function itemTitle(event: PushEvent): string | undefined {
  switch (event.kind) {
    case "message": return (event.attachments?.[0] ?? event.attachment)?.name ?? event.text;
    case "view": return event.title;
    case "handoff": return event.message;
    case "approval": return event.tool;
    case "progress": return event.detail;
    default: return undefined;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type NewEvent = DistributiveOmit<PushEvent, "id" | "at"> & { at?: number };
export type PushApproval = Extract<PushEvent, { kind: "approval" }>;
export type PushQuestion = Extract<PushEvent, { kind: "question" }>;

export class EventQueue {
  private readonly store: EventStore;
  private readonly waiters = new Set<() => void>();
  private generation: string;
  private nextId: number;
  /** The open call of a session, and what to do with what is sent during it. */
  call?: { of: (sessionId: string) => string | undefined; sent: (event: PushEvent) => void };

  constructor(file?: string, resumable: ReadonlySet<string> = new Set()) {
    this.store = new EventStore(file);
    const meta = this.store.read(db => db.prepare("SELECT * FROM metadata").get()!);
    this.generation = String(meta.epoch);
    this.nextId = Number(meta.next);
    for (const event of this.pending()) {
      if (event.kind !== "turn-status" || resumable.has(event.turnId)) continue;
      this.push({ kind: "turn-status", turnId: event.turnId, state: "failed", reason: "Turn interrupted by server restart",
        ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}) });
    }
  }

  get epoch(): string { return this.generation; }
  get empty(): boolean { return this.store.read(db => !db.prepare("SELECT 1 FROM events LIMIT 1").get()); }
  cursor(): number { return this.nextId - 1; }
  pending(): PushEvent[] { return this.store.pending(); }
  openTurn(session: string, defaultId: string): PushEvent | undefined {
    return this.pending().reverse().find(e => e.kind === "turn-status" && (e.sessionId ?? defaultId) === session);
  }

  private append(events: NewEvent[], seed = false, dispatch = false): PushEvent[] {
    const epoch = seed ? randomUUID() : this.generation;
    const now = Date.now();
    const rows = this.store.write(db => {
      const start = Number(db.prepare("SELECT next FROM metadata WHERE epoch=?").get(this.generation)?.next);
      if (!Number.isSafeInteger(start)) throw new Error("Event store changed");
      const inserted = events.map((event, index) => {
        const row = { ...event, id: start + index, at: event.at ?? now } as PushEvent;
        const callId = CALL_ITEMS.has(row.kind) && row.sessionId !== undefined ? this.call?.of(row.sessionId) : undefined;
        if (callId !== undefined) row.callId = callId;
        // Only a new inbound message can quote a retired marker. Preserve that distinction on retry.
        if (dispatch && row.kind === "user" && isRetiredDraftApproval(row)) row.literalText = true;
        insertEvent(db, row);
        if (row.kind === "turn-status" && row.state === "started" && row.sourceMessage?.startsWith("push-")) {
          db.prepare("DELETE FROM pending WHERE key=?").run("dispatch:" + row.sourceMessage.slice(5));
        }
        const obliged = row.kind === "user" ? row.id : row.kind === "retry" ? row.userMessageId : undefined;
        if (dispatch && obliged !== undefined) {
          db.prepare("INSERT OR REPLACE INTO pending VALUES(?,?)").run("dispatch:" + obliged, obliged);
        }
        return row;
      });
      db.prepare("UPDATE metadata SET epoch=?, next=?").run(epoch,start + inserted.length);
      return inserted;
    });
    this.nextId = rows.at(-1)!.id + 1;
    this.generation = epoch;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    for (const row of rows) if (CALL_ITEMS.has(row.kind) && row.callId !== undefined) this.call?.sent(row);
    return rows;
  }

  seed(events: NewEvent[]): void {
    if (events.length && this.empty) this.append(events, true);
  }

  /** Persist the inbound message or retry and its dispatch obligation in one transaction. */
  pushMany(events: NewEvent[]): PushEvent[] {
    return this.append(events, false, true);
  }

  dispatched(id: number): void {
    this.store.write(db => db.prepare("DELETE FROM pending WHERE key=?").run("dispatch:" + id));
  }

  push<E extends NewEvent>(event: E): Extract<PushEvent, { kind: E["kind"] }> {
    return this.append([event])[0] as Extract<PushEvent, { kind: E["kind"] }>;
  }

  since(cursor: number, limit = -1): PushEvent[] {
    return this.store.read(db => query(db,"SELECT body FROM events WHERE id>? ORDER BY id LIMIT ?",cursor,limit));
  }

  history(session: string, defaultId: string, before: number, limit: number) {
    const scope = sessionScope(session,defaultId);
    return this.store.read(db => {
      const page = `SELECT id,body FROM events e INDEXED BY by_session WHERE session=? AND id<?
        AND kind IN ('user','message','notice','error','progress','call','question','handoff','view')
        AND (kind!='user' OR json_extract(body, '$.clarificationId') IS NULL)
        AND (kind!='error' OR NOT EXISTS (SELECT 1 FROM events r WHERE r.kind='retry'
          AND r.ref=CAST(e.id AS TEXT) AND r.session IN (?,?)))`;
      const cursor = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
      const spoken = query(db, `${page} UNION ALL ${page} ORDER BY id DESC LIMIT ?`,
        scope[0], cursor, ...scope, scope[1], cursor, ...scope, Math.trunc(limit)).reverse();
      const events = spoken.flatMap(e => related(db,e,scope) ?? []);
      return { spoken, events };
    });
  }

  /** The shared read mark of a session and what arrived after it; no mark until a client sets one. */
  readState(session: string, defaultId: string): { through?: number; unread: number; oldest?: { id: number; at: number } } {
    const scope = sessionScope(session,defaultId);
    return this.store.read(db => {
      const mark = query(db,"SELECT body FROM events WHERE session=? AND kind='read' ORDER BY id DESC LIMIT 1",session)[0];
      const through = mark?.kind === "read" ? mark.through : undefined;
      const row = db.prepare(`SELECT count(CASE WHEN kind!='question' AND kind!='notice' THEN 1 END) AS unread, min(id) AS id
        FROM events WHERE session IN (?,?) AND kind IN ('message','view','notice','question') AND id>?`).get(...scope,through ?? 0)!;
      const oldest = row.id === null ? undefined : query(db,"SELECT body FROM events WHERE id=?",Number(row.id))[0];
      return {
        ...(through !== undefined ? { through } : {}),
        unread: Number(row.unread),
        ...(oldest ? { oldest: { id: oldest.id, at: oldest.at } } : {}),
      };
    });
  }

  /** The newest thing said in a session, one index lookup per kind; a clarification stays out of the chat. */
  lastMessage(session: string, defaultId: string): Extract<PushEvent, { kind: "user" | "message" }> | undefined {
    const newest = this.store.read(db => sessionScope(session,defaultId).flatMap(scope => (["user","message"] as const).flatMap(kind =>
      query(db,`SELECT body FROM events INDEXED BY by_kind WHERE session=? AND kind=?
        AND (kind!='user' OR json_extract(body, '$.clarificationId') IS NULL) ORDER BY id DESC LIMIT 1`,scope,kind))))
      .sort((a, b) => b.id - a.id)[0];
    return newest?.kind === "user" || newest?.kind === "message" ? newest : undefined;
  }

  lastUserText(session: string | undefined): string | undefined {
    const last = this.store.read(db => query(db,"SELECT body FROM events INDEXED BY by_kind WHERE session=? AND kind='user' ORDER BY id DESC LIMIT 1",session ?? "")[0]);
    return last?.kind === "user" ? last.text : undefined;
  }

  byReference(kind: PushEvent["kind"], key: string | number): PushEvent | undefined {
    return this.store.read(db => query(db,"SELECT body FROM events WHERE kind=? AND ref=? ORDER BY id DESC LIMIT 1",kind,String(key))[0]);
  }

  callItems(callId: string): { items?: CallItem[] } {
    const items = this.store.read(db => query(db,`SELECT body FROM events WHERE kind IN (${[...CALL_ITEMS].map(() => "?").join()}) AND ref=? ORDER BY id`,...CALL_ITEMS,callId))
      .map((event) => {
        const title = itemTitle(event)?.trim().slice(0, 120);
        return { id: event.id, kind: event.kind as CallItem["kind"], at: event.at, ...(title ? { title } : {}) };
      });
    return items.length > 0 ? { items } : {};
  }

  callOrigin(callId: string, fallback = "user"): CallOrigin {
    const e = this.byReference("call-request",callId);
    if (e?.kind === "call-request") return { initiator: e.initiator, initiatorKind: e.initiatorKind, initiatorTitle: e.initiatorTitle };
    return { initiator: fallback, initiatorKind: fallback === "user" || fallback === "agent" ? fallback : "routine" };
  }

  hasUserMessage(id: number): boolean { return this.event(id)?.kind === "user"; }
  hasMessage(id: number): boolean {
    const kind = this.event(id)?.kind;
    return kind === "user" || kind === "message";
  }

  event(id: number): PushEvent | undefined {
    return this.store.read(db => query(db,"SELECT body FROM events WHERE id=?",id)[0]);
  }

  userUpload(uploadId: string): Extract<PushEvent, { kind: "user" }> | undefined {
    const e = this.byReference("user",uploadId);
    return e?.kind === "user" ? e : undefined;
  }

  hasStartedTurn(sourceMessage: string): boolean {
    return this.store.read(db => !!db.prepare("SELECT 1 FROM events WHERE kind='turn-status' AND ref=? AND json_extract(body,'$.state')='started' LIMIT 1").get(sourceMessage));
  }

  retryEvents(session: string, defaultId: string, after: number, before: number, kind: "user" | "error", ascending = false) {
    return this.store.read(db => query(db,`SELECT body FROM events WHERE session IN (?,?) AND kind=? AND id>? AND id<?
      ORDER BY id ${ascending ? "ASC" : "DESC"} LIMIT 64`,...sessionScope(session,defaultId),kind,after,before));
  }

  /** Resolves with what is new, or with nothing after `ms`. This is the long poll: no socket
   * needed, and a dropped connection is just the next request. */
  async wait(cursor: number, ms: number, signal?: AbortSignal): Promise<PushEvent[]> {
    const pending = this.since(cursor, 300);
    if (pending.length > 0 || ms <= 0) return pending;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
    return this.since(cursor, 300);
  }

}
