import { parseOutcome, type ProgressOutcome } from "./push";
import { asObject, instantString, list, num, numOrNull, parseParams, str } from "./parse";
import type { TextParams } from "./parse";
import { parseAgentError, parseAttachment, parseAttachments, parseHandoffInfo, parsePushEvent, parseQuestion, parseSubagents, parseTodoAttachment, parseView } from "./push";
import type { AgentError, HandoffInfo, PushAttachment, PushEvent, PushView, Question, SubagentInfo, TodoSummary } from "./push";
import { parseCallReference, parseCallTurn, type CallReference, type CallTurn } from "./call";

export interface HistoryMessage {
  outcome?: ProgressOutcome;
  id: number;
  role: "user" | "assistant" | "tool" | string;
  text: string;
  at: string;
  kind: string;
  attachment: PushAttachment | null;
  attachments: PushAttachment[];
  tool: string;
  detail: string;
  turnStatus: PushEvent | null;
  reaction: string | null;
  replyTo: number | null;
  todo: TodoSummary | null;
  question: Question | null;
  handoff: HandoffInfo | null;
  view: PushView | null;
  error: AgentError | null;
  userMessageId: number | null;
  title: string;
  durationSeconds: number;
  startedAt: number;
  turns: CallTurn[];
  callId: string;
  callAudio: string;
  callEnding: string;
  callItems: CallReference[];
  originKind: string;
  originTitle: string;
  uploadId: string;
  noticeCode: string;
  noticeParams: TextParams;
}

export interface HistoryPage {
  messages: HistoryMessage[];
  cursor: number;
  before: number | null;
  approvals: PushEvent[];
  questions: PushEvent[];
  epoch: string | null;
  reset: boolean;
  subagents: { active: number; items: SubagentInfo[] } | null;
  /** Call open in this session. */
  call: string | null;
}

export interface Pending {
  cursor: number;
  events: PushEvent[];
  epoch: string | null;
  reset: boolean;
  instanceName: string | null;
}

export function parseHistoryMessage(raw: unknown): HistoryMessage {
  const json = asObject(raw);
  const kind = str(json.kind);
  return {
    id: num(json.id),
    role: str(json.role, "assistant"),
    text: str(json.text),
    at: instantString(json.at),
    kind,
    attachment: parseAttachment(json.attachment),
    attachments: parseAttachments(json.attachments),
    tool: str(json.tool),
    detail: str(json.detail),
    ...parseOutcome(json.outcome),
    turnStatus: kind === "turn-status" ? parsePushEvent(json) : null,
    reaction: typeof json.reaction === "string" ? json.reaction : null,
    replyTo: numOrNull(json.replyTo),
    todo: parseTodoAttachment(json.todo),
    question: kind === "question" ? parseQuestion(json) : null,
    handoff: kind === "handoff" ? parseHandoffInfo(json) : null,
    view: kind === "view" ? parseView(json) : null,
    error: kind === "error" ? parseAgentError(json) : null,
    userMessageId: numOrNull(json.userMessageId),
    title: str(json.title),
    durationSeconds: num(json.durationSeconds),
    startedAt: num(json.startedAt),
    turns: list(json.turns).map(parseCallTurn),
    callId: str(json.callId),
    callAudio: str(json.audio),
    callEnding: str(json.ending),
    callItems: list(json.items).map(parseCallReference),
    originKind: str(json.initiatorKind),
    originTitle: str(json.initiatorTitle),
    uploadId: str(json.uploadId),
    noticeCode: kind === "notice" ? str(json.code) : "",
    noticeParams: kind === "notice" ? parseParams(json.params) : {},
  };
}

export function parseHistoryPage(raw: unknown): HistoryPage {
  const json = asObject(raw);
  const rawMessages = Array.isArray(json.messages) ? json.messages : list(json.events);
  const messages = rawMessages.map((event) => {
    const obj = asObject(event);
    const role =
      obj.kind === "user" || obj.side === "user"
        ? "user"
        : obj.kind === "progress"
          ? "tool"
          : "assistant";
    return parseHistoryMessage({ ...obj, role });
  });
  const questionsRaw = list(json.questions);
  if (questionsRaw.length > 0) {
    const ids = new Set(messages.map((message) => message.id));
    for (const question of questionsRaw) {
      const parsed = parseHistoryMessage({ ...asObject(question), kind: "question" });
      if (!ids.has(parsed.id)) {
        messages.push(parsed);
        ids.add(parsed.id);
      }
    }
    messages.sort((a, b) => a.id - b.id);
  }
  const approvals = list(json.approvals).map((approval) =>
    parsePushEvent({ ...asObject(approval), kind: "approval" }),
  );
  return {
    messages,
    cursor: num(json.cursor),
    before: numOrNull(json.before),
    approvals,
    questions: questionsRaw.map((question) => parsePushEvent({ ...asObject(question), kind: "question" })),
    epoch: typeof json.epoch === "string" ? json.epoch : null,
    reset: json.reset === true,
    subagents: parseSubagents(json.subagents),
    call: str(json.call) || null,
  };
}

export function parsePending(raw: unknown, since: number): Pending {
  const json = asObject(raw);
  return {
    cursor: num(json.cursor, since),
    epoch: typeof json.epoch === "string" ? json.epoch : null,
    reset: json.reset === true,
    instanceName: typeof json.instanceName === "string" ? json.instanceName : null,
    events: list(json.events).map(parsePushEvent),
  };
}
