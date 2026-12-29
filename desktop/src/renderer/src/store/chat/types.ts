import type { ProgressOutcome } from "../../api/models/push";
import type { AgentError, CallInvitation, CallReference, CallTurn, HandoffInfo, PushAttachment, PushEvent, PushView, Question, TodoSummary } from "../../api/models";

export type SessionStatus = "idle" | "loading" | "ready" | "offline" | "unpaired";

export interface UserMessageItem {
  kind: "user";
  key: string;
  id: number;
  localId?: string;
  text: string;
  at: number;
  attachments: PushAttachment[];
  replyTo?: number | null;
  todo?: TodoSummary | null;
  pending?: boolean;
  outboxId?: string;
  state?: "queued" | "sending" | "failed";
  error?: string | null;
  progress?: number | null;
  uploadId?: string;
  localUpload?: {
    name: string;
    mime: string;
    size: number;
    previewUrl?: string;
    voiceDuration?: number;
    peaks?: number[];
  } | null;
}

export interface AssistantMessageItem {
  use?: { name: string; site: string; title: string; last4: string; amount: number | null; currency: string; asked: boolean; logo: string; payment: PaymentState | null };
  kind: "assistant";
  key: string;
  id: number;
  text: string;
  at: number;
  attachments: PushAttachment[];
  reaction?: string | null;
  replyTo?: number | null;
  notice?: boolean;
  /** An outage notice; `job` names the routine it stopped, if any. */
  failure?: { job: string; reason: string };
}

export interface ToolItem {
  outcome?: ProgressOutcome;
  kind: "tool";
  key: string;
  id: number;
  tool: string;
  detail: string;
  at: number;
}

export interface ErrorItem {
  kind: "error";
  key: string;
  id: number;
  error: AgentError;
  at: number;
  sourceMessage?: string;
  userMessageId?: number;
}

export interface QuestionItem {
  kind: "question";
  key: string;
  id: number;
  at: number;
  question: Question;
}

export interface ViewItem {
  kind: "view";
  key: string;
  id: number;
  at: number;
  view: PushView;
}

export interface CallItem {
  kind: "call";
  key: string;
  id: number;
  at: number;
  durationSeconds: number;
  /** 0 in calls saved before it was recorded. */
  startedAt: number;
  turns: CallTurn[];
  items: CallReference[];
  callId: string;
  audio: string;
  ending: string;
  originKind: string;
  originTitle: string;
}

export interface HandoffItem {
  kind: "handoff";
  key: string;
  id: number;
  at: number;
  handoff: HandoffInfo;
}

export type TimelineItem = {
  /** Call during which it was sent. */
  callId?: string;
} & (
  | UserMessageItem
  | AssistantMessageItem
  | ToolItem
  | ErrorItem
  | QuestionItem
  | ViewItem
  | CallItem
  | HandoffItem);

export interface ApprovalItem {
  key: string;
  requestId: string;
  event: PushEvent;
  resolvedSide?: string | null;
  expired?: boolean;
  resolving?: boolean;
  error?: string | null;
  errorCode?: string | null;
  retryAfterSeconds?: number | null;
  lockoutUntil?: number | null;
}

export interface OutboxUpload {
  name: string;
  mime: string;
  bytes: Uint8Array;
  previewUrl?: string;
  isImage?: boolean;
  isAudio?: boolean;
  voiceDuration?: number;
  peaks?: number[];
}

export interface OutboxItem {
  localId: string;
  text: string;
  upload?: Omit<OutboxUpload, "bytes"> & { bytes: Blob | Uint8Array };
  voiceUploadId?: string;
  replyTo?: number | null;
  todo?: TodoSummary | null;
  createdAt: number;
  state: "queued" | "sending" | "failed";
  error?: string | null;
  progress?: number | null;
}

export interface InstanceChat {
  status: SessionStatus;
  error: string | null;
  epoch: string | null;
  cursor: number;
  before: number | null;
  loadingEarlier: boolean;
  items: TimelineItem[];
  approvals: ApprovalItem[];
  working: boolean;
  activity: string | null;
  incomingCall: CallInvitation | null;
  /** Call open in this session on any device: messages wait for it to end. */
  liveCall: string | null;
  /** Event that opened that call; 0 when the call was already open. */
  liveCallFrom: number;
  subagents: { id: string; name: string }[];
  outbox: OutboxItem[];
  draftText: string;
}

export function emptyChat(): InstanceChat {
  return {
    status: "idle",
    error: null,
    epoch: null,
    cursor: 0,
    before: null,
    loadingEarlier: false,
    items: [],
    approvals: [],
    working: false,
    activity: null,
    incomingCall: null,
    liveCall: null,
    liveCallFrom: 0,
    subagents: [],
    outbox: [],
    draftText: "",
  };
}

export function eventKey(id: number): string {
  return `e-${id}`;
}

// Older servers sent routine deliveries as untagged notices; they are chat messages. Approval
// failures, call starts and failed turns stay system notice lines.
const FAILURE_NOTICES = new Set(["model.unavailable", "routine.retry", "routine.exhausted"]);

export function noticeFailure(code: string, params: Record<string, unknown>): Pick<AssistantMessageItem, "failure"> {
  if (!FAILURE_NOTICES.has(code)) return {};
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  return { failure: { job: text(params.job), reason: text(params.reason) } };
}

/** An account or a card used without asking, as it stays in the chat. */
const PAYMENT_RESULTS = ["paid", "rejected", "unknown"] as const;
export type PaymentState = { result: (typeof PAYMENT_RESULTS)[number]; reason: string };

export function paymentState(result: unknown, reason: unknown): PaymentState {
  return { result: PAYMENT_RESULTS.find((known) => known === result) ?? "unknown", reason: typeof reason === "string" ? reason : "" };
}

export function noticeUse(code: string, params: Record<string, unknown>): Pick<AssistantMessageItem, "use"> {
  if (code !== "vault.login" && code !== "vault.card") return {};
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    use: {
      name: text(params.shop) || text(params.site), site: text(params.site), title: text(params.title), last4: text(params.last4),
      amount: typeof params.amount === "number" ? params.amount : null, currency: text(params.currency), asked: params.asked === 1, logo: text(params.logo),
      // Older records never knew how it ended.
      payment: params.payment === undefined ? null : paymentState(params.result, params.reason),
    },
  };
}

export function isRoutineNotice(kind: string, text: string, code = ""): boolean {
  if (kind !== "notice" || code !== "") return false;
  return !/^(?:Approval \S+:|\[call started by [^\]]+\]|the turn (?:was )?stopped)/.test(text);
}

export function chatKey(instanceId: string, sessionId: string): string {
  return `${instanceId}:${sessionId}`;
}

export function splitChatKey(key: string): { instanceId: string; sessionId: string } {
  const index = key.indexOf(":");
  if (index < 0) return { instanceId: key, sessionId: "" };
  return { instanceId: key.slice(0, index), sessionId: key.slice(index + 1) };
}

export function groupEventsBySession(
  events: PushEvent[],
  defaultSessionId: string,
): Map<string, PushEvent[]> {
  const groups = new Map<string, PushEvent[]>();
  for (const event of events) {
    const sessionId = event.sessionId || defaultSessionId;
    const group = groups.get(sessionId);
    if (group) group.push(event);
    else groups.set(sessionId, [event]);
  }
  return groups;
}
