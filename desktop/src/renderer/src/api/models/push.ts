import { asObject, bool, cleanFileName, instantString, list, num, numOrNull, parseParams, str, toEpoch } from "./parse";
import type { Json, TextParams } from "./parse";
import { parseVaultUse, type VaultUse } from "./vault";
import { parseCallReference, parseCallTurn } from "./call";
import type { CallReference, CallTurn } from "./call";

export interface PushAttachment {
  path: string;
  mime: string;
  name: string;
  bytes: number;
}

export type QuestionState = "pending" | "answered" | "expired" | "interrupted";

export interface QuestionResult {
  state: QuestionState;
  answer: string | null;
}

export interface Question {
  questions?: { question: string; options: string[] }[];
  id: number;
  text: string;
  options: string[];
  expiresAt: number | null;
  result: QuestionResult | null;
}

export interface PushView {
  id: string;
  title: string;
  code: string;
  format: string;
}

export interface TodoSummary {
  id: string;
  title: string;
  due: string | null;
  description: string | null;
  sessionId: string | null;
}

export interface CallInvitation {
  id: string;
  reason: string;
  expiresAt: number;
  origin: string;
  originKind: string;
  originTitle: string;
}

export type HandoffStatus = "pending" | "confirmed" | "expired" | "cancelled";
export type HandoffCloseStatus = Exclude<HandoffStatus, "pending">;

export interface HandoffInfo {
  id: string;
  message: string;
  expiresAt: number;
  closed: boolean;
  status: HandoffCloseStatus | null;
}

export interface PushOption {
  id: string;
  text: string;
}

export interface AgentError {
  profileFailure?: boolean;
  code: string;
  message: string;
  retryable: boolean;
  actions: string[];
}

export type ProgressOutcome =
  | "task-created"
  | "task-closed"
  | "routine-created"
  | "routine-edited"
  | "routine-paused"
  | "routine-resumed"
  | "routine-deleted";

const PROGRESS_OUTCOMES = new Set<string>([
  "task-created",
  "task-closed",
  "routine-created",
  "routine-edited",
  "routine-paused",
  "routine-resumed",
  "routine-deleted",
]);

export function parseOutcome(value: unknown): { outcome?: ProgressOutcome } {
  return typeof value === "string" && PROGRESS_OUTCOMES.has(value) ? { outcome: value as ProgressOutcome } : {};
}

export interface ApprovalDesign {
  html: string;
  go: string;
  ok: string;
  no: string;
}

function parseApprovalDesign(value: unknown): ApprovalDesign | null {
  const json = asObject(value);
  const [html, go, ok, no] = [str(json.html), str(json.go), str(json.ok), str(json.no)];
  return html && go && ok && no ? { html, go, ok, no } : null;
}

export interface PushEvent {
  outcome?: ProgressOutcome;
  id: number;
  kind: string;
  sessionId: string;
  text: string;
  tool: string;
  detail: string;
  turnId: string;
  sourceMessage: string;
  state: string;
  phase: string;
  reason: string;
  reasonCode: string;
  reasonParams: TextParams;
  preview: string;
  details: string;
  detailsShortened: boolean;
  recipientsShortened: boolean;
  noticeCode: string;
  noticeParams: TextParams;
  noticeId: number;
  result: string;
  requestId: string;
  side: string;
  expiresAt: string;
  options: PushOption[];
  challenge: string;
  requiresSignature: boolean;
  requiresVaultUnlock: boolean;
  /** Its card is being drawn. */
  designing: boolean;
  card: ApprovalDesign | null;
  vault: VaultUse | null;
  attachment: PushAttachment | null;
  attachments: PushAttachment[];
  at: number;
  durationSeconds: number;
  startedAt: number;
  turns: CallTurn[];
  callId: string;
  callAudio: string;
  callEnding: string;
  callItems: CallReference[];
  callInvitation: CallInvitation | null;
  messageId: number | null;
  /** Last event another client read, on a `read` event. */
  through: number;
  replyTo: number | null;
  todo: TodoSummary | null;
  emoji: string | null;
  question: Question | null;
  questionResult: QuestionResult | null;
  handoffId: string;
  message: string;
  handoffStatus: HandoffCloseStatus | null;
  view: PushView | null;
  error: AgentError | null;
  userMessageId: number | null;
  errorId: number | null;
  title: string;
  uploadId: string;
  originKind: string;
  originTitle: string;
  initiatorKind: string;
  initiatorTitle: string;
  subagentsActive: number;
  subagentsItems: { id: string; name: string }[];
}

export interface SubagentInfo {
  id: string;
  name: string;
}
export function parseAttachment(raw: unknown): PushAttachment | null {
  const json = asObject(raw);
  const path = str(json.path).trim();
  if (!path) return null;
  const mime = str(json.mime).trim();
  const given = str(json.name).trim();
  return {
    path,
    mime,
    name: cleanFileName(given || path.split(/[\\/]/).pop() || "file"),
    bytes: num(json.bytes),
  };
}

export function parseAttachments(raw: unknown): PushAttachment[] {
  return list(raw)
    .map(parseAttachment)
    .filter((item): item is PushAttachment => item !== null);
}

export function parseQuestionResult(raw: unknown): QuestionResult {
  const json = asObject(raw);
  if (typeof json.answer === "string") return { state: "answered", answer: json.answer };
  if (json.expired === true) return { state: "expired", answer: null };
  return { state: "interrupted", answer: null };
}

export function parseQuestion(raw: unknown): Question {
  const json = asObject(raw);
  const rawExpires = json.expiresAt;
  const expiresAt =
    rawExpires === undefined || rawExpires === null || rawExpires === ""
      ? null
      : toEpoch(rawExpires);
  return {
    id: num(json.id),
    text: str(json.question, str(json.text)),
    questions: list(json.questions).map(asObject).map(field => ({ question: str(field.question), options: list(field.options).filter((x): x is string => typeof x === "string") })),
    options: list(json.options).filter((item): item is string => typeof item === "string"),
    expiresAt,
    result: json.closed === true ? parseQuestionResult(json) : null,
  };
}

export function questionState(question: Question): QuestionState {
  if (question.result) return question.result.state;
  if (question.expiresAt !== null && question.expiresAt <= Date.now()) return "expired";
  return "pending";
}

export function parseHandoffCloseStatus(raw: unknown): HandoffCloseStatus | null {
  return raw === "confirmed" || raw === "expired" || raw === "cancelled" ? raw : null;
}

export function parseHandoffInfo(raw: unknown): HandoffInfo | null {
  const json = asObject(raw);
  const id = str(json.handoffId).trim();
  if (!id) return null;
  return {
    id,
    message: str(json.message, str(json.text)),
    expiresAt: toEpoch(json.expiresAt),
    closed: json.closed === true,
    status: parseHandoffCloseStatus(json.status),
  };
}

export function parseView(raw: unknown): PushView {
  const json = asObject(raw);
  return {
    id: str(json.viewId, str(json.id)),
    title: str(json.title),
    code: str(json.code),
    format: str(json.format, "html") || "html",
  };
}

export function parseAgentError(raw: unknown): AgentError {
  const json = asObject(raw);
  return {
    code: str(json.code, "unknown"),
    message: str(json.message, str(json.text)),
    retryable: bool(json.retryable),
    ...(json.profileFailure === true ? { profileFailure: true } : {}),
    actions: list(json.actions).filter((item): item is string => typeof item === "string"),
  };
}

export function parseCallInvitation(raw: unknown): CallInvitation | null {
  const json = asObject(raw);
  const id = json.callId;
  if (typeof id !== "string" || !id) return null;
  const expiresAt = toEpoch(json.expiresAt);
  if (!expiresAt) return null;
  return {
    id,
    reason: str(json.reason),
    expiresAt,
    origin: "",
    originKind: str(json.initiatorKind),
    originTitle: str(json.initiatorTitle),
  };
}

export function parsePushEvent(raw: unknown): PushEvent {
  const json = asObject(raw);
  const kind = str(json.kind);
  const options = list(json.options)
    .map((item) => asObject(item))
    .map((item) => ({ id: str(item.id, "no"), text: str(item.text) }));
  return {
    id: num(json.id),
    kind,
    sessionId: str(json.sessionId),
    text: str(json.text),
    tool: str(json.tool),
    detail: str(json.detail),
    ...parseOutcome(json.outcome),
    turnId: str(json.turnId),
    sourceMessage: str(json.sourceMessage),
    state: str(json.state),
    phase: str(json.phase),
    reason: str(json.reason),
    reasonCode: str(json.reasonCode),
    reasonParams: parseParams(json.reasonParams),
    preview: str(json.preview),
    details: str(json.details),
    detailsShortened: json.detailsShortened === true,
    recipientsShortened: json.recipientsShortened === true,
    noticeCode: kind === "notice" ? str(json.code) : "",
    noticeParams: kind === "notice" ? parseParams(json.params) : {},
    noticeId: num(json.noticeId),
    result: str(json.result),
    requestId: str(json.requestId),
    side: str(json.side),
    expiresAt: instantString(json.expiresAt),
    options,
    challenge: str(json.challenge),
    requiresSignature: json.requiresSignature === true,
    requiresVaultUnlock: json.requiresVaultUnlock === true,
    designing: json.designing === true,
    card: parseApprovalDesign(json.card),
    vault: parseVaultUse(json.vault),
    attachment: parseAttachment(json.attachment),
    attachments: parseAttachments(json.attachments),
    at: toEpoch(json.at),
    durationSeconds: num(json.durationSeconds),
    startedAt: num(json.startedAt),
    turns: list(json.turns).map(parseCallTurn),
    callId: str(json.callId),
    callAudio: str(json.audio),
    callEnding: str(json.ending),
    callItems: list(json.items).map(parseCallReference),
    callInvitation: kind === "call-request" ? parseCallInvitation(json) : null,
    messageId: numOrNull(json.messageId),
    through: num(json.through),
    replyTo: numOrNull(json.replyTo),
    todo: parseTodoAttachment(json.todo),
    emoji: typeof json.emoji === "string" ? json.emoji : null,
    question: kind === "question" ? parseQuestion(json) : null,
    questionResult: kind === "question-done" ? parseQuestionResult(json) : null,
    handoffId: str(json.handoffId),
    message: str(json.message),
    handoffStatus: kind === "handoff-done" ? parseHandoffCloseStatus(json.status) : null,
    view: kind === "view" ? parseView(json) : null,
    error: kind === "error" ? parseAgentError(json) : null,
    userMessageId: numOrNull(json.userMessageId),
    errorId: numOrNull(json.errorId),
    title: str(json.title),
    uploadId: str(json.uploadId),
    originKind: str(json.initiatorKind),
    originTitle: str(json.initiatorTitle),
    initiatorKind: str(json.initiatorKind),
    initiatorTitle: str(json.initiatorTitle),
    subagentsActive: kind === "subagents" ? num(json.active) : 0,
    subagentsItems:
      kind === "subagents"
        ? list(json.items)
            .map((item) => asObject(item))
            .map((item) => ({ id: str(item.id), name: str(item.name) }))
        : [],
  };
}

export function parseSubagents(
  raw: unknown,
): { active: number; items: SubagentInfo[] } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const json = raw as Json;
  const items = list(json.items)
    .map((item) => asObject(item))
    .map((item) => ({ id: str(item.id), name: str(item.name) }));
  return { active: num(json.active, items.length), items };
}

export function mediaOf(item: { attachment: PushAttachment | null; attachments: PushAttachment[] }) {
  return item.attachments.length > 0
    ? item.attachments
    : item.attachment
      ? [item.attachment]
      : [];
}
export function parseTodoSummary(raw: unknown): TodoSummary {
  const json = asObject(raw);
  const description = str(json.content).trim();
  const sessionId = str(json.sessionId).trim();
  return {
    id: str(json.id),
    title: str(json.title),
    due: typeof json.due === "string" ? json.due : null,
    description: description || null,
    sessionId: sessionId || null,
  };
}

export function parseTodoAttachment(raw: unknown): TodoSummary | null {
  if (typeof raw !== "object" || raw === null) return null;
  const todo = parseTodoSummary(raw);
  return todo.id && todo.title ? todo : null;
}
