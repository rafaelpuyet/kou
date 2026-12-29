import { z } from "zod";
import {
  ApprovalReasonCodeSchema,
  AttachmentSchema,
  ApprovalSideSchema,
  CallEndingSchema,
  CallItemSchema,
  CallTurnSchema,
  MessageButtonSchema,
  NoticeCodeSchema,
  PaymentResultSchema,
  PushOptionSchema,
  TextParamsSchema,
  TodoAttachmentSchema,
  TurnErrorActionSchema,
  TurnErrorCodeSchema,
  TurnPhaseSchema,
} from "../common.js";

/** Call during which it was sent; its `call` event lists it in `items`. */
const duringCall = z.string().optional();

export const PushMessageEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("message"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: duringCall,
  text: z.string(),
  replyTo: z.number().optional(),
  buttons: z.array(MessageButtonSchema).optional(),
  attachment: AttachmentSchema.optional(),
  attachments: z.array(AttachmentSchema).optional(),
});
export type PushMessageEvent = z.infer<typeof PushMessageEventSchema>;

export const NoticeEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("notice"),
  at: z.number(),
  sessionId: z.string().optional(),
  text: z.string(),
  code: NoticeCodeSchema.optional(),
  params: TextParamsSchema.optional(),
});
export type NoticeEvent = z.infer<typeof NoticeEventSchema>;

export const CallRequestEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("call-request"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: z.string(),
  reason: z.string(),
  expiresAt: z.number(),
  initiator: z.string(),
  initiatorKind: z.enum(["routine", "notification", "agent", "user"]).optional(),
  initiatorTitle: z.string().optional(),
});
export type CallRequestEvent = z.infer<typeof CallRequestEventSchema>;

/** A call opened in this session; its `call` event says that it is over. */
export const CallLiveEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("call-live"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: z.string(),
});

export const CallRequestDoneEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("call-request-done"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: z.string(),
  answered: z.boolean(),
});
export type CallRequestDoneEvent = z.infer<typeof CallRequestDoneEventSchema>;

export const ErrorEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("error"),
  at: z.number(),
  sessionId: z.string().optional(),
  code: TurnErrorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
  profileFailure: z.boolean().optional(),
  actions: z.array(TurnErrorActionSchema),
  userMessageId: z.number().optional(),
});
export type ErrorEvent = z.infer<typeof ErrorEventSchema>;

export const RetryEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("retry"),
  at: z.number(),
  sessionId: z.string().optional(),
  userMessageId: z.number(),
  errorId: z.number().optional(),
});
export type RetryEvent = z.infer<typeof RetryEventSchema>;

export const UserEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("user"),
  at: z.number(),
  sessionId: z.string().optional(),
  text: z.string(),
  replyTo: z.number().optional(),
  todo: TodoAttachmentSchema.optional(),
  attachment: AttachmentSchema.optional(),
  attachments: z.array(AttachmentSchema).optional(),
  uploadId: z.string().optional(),
});
export type UserEvent = z.infer<typeof UserEventSchema>;

export const ReactionEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("reaction"),
  at: z.union([z.number(), z.string()]),
  sessionId: z.string().optional(),
  messageId: z.number(),
  emoji: z.string(),
});
export type ReactionEvent = z.infer<typeof ReactionEventSchema>;

/** What became of the payment told by the notice `noticeId`. The last one counts. */
export const PaymentEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("payment"),
  at: z.number(),
  sessionId: z.string().optional(),
  noticeId: z.number(),
  result: PaymentResultSchema,
  /** What the page said, in the person's language. */
  reason: z.string().optional(),
});
export type PaymentEvent = z.infer<typeof PaymentEventSchema>;

export const ProgressOutcomeSchema = z.enum([
  "task-created",
  "task-closed",
  "routine-created",
  "routine-edited",
  "routine-paused",
  "routine-resumed",
  "routine-deleted",
]);
export type ProgressOutcome = z.infer<typeof ProgressOutcomeSchema>;

export const ProgressEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("progress"),
  outcome: ProgressOutcomeSchema.optional(),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: duringCall,
  tool: z.string(),
  detail: z.string(),
});
export type ProgressEvent = z.infer<typeof ProgressEventSchema>;

export const TurnStatusEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("turn-status"),
  at: z.number(),
  sessionId: z.string().optional(),
  turnId: z.string(),
  state: z.enum(["started", "running", "done", "failed"]),
  phase: TurnPhaseSchema.optional(),
  detail: z.string().optional(),
  sourceMessage: z.string().optional(),
  reason: z.string().optional(),
});
export type TurnStatusEvent = z.infer<typeof TurnStatusEventSchema>;

/** What a saved account or card is about to be used for. Only `site` and `receiver` are facts of the page. */
export const VaultUseSchema = z.looseObject({
  type: z.enum(["login", "card"]),
  site: z.string(),
  receiver: z.string().optional(),
  logo: z.string().optional(),
  purpose: z.string().optional(),
  purchase: z.looseObject({
    amount: z.number(),
    currency: z.string(),
    shop: z.string().optional(),
    site: z.string().optional(),
    recurring: z.string().optional(),
    items: z.array(z.looseObject({ name: z.string(), detail: z.string().optional(), amount: z.number().optional(), image: z.string().optional() })).optional(),
  }).optional(),
  accounts: z.array(z.looseObject({ id: z.string(), title: z.string(), last4: z.string().optional() })),
});
export type VaultUse = z.infer<typeof VaultUseSchema>;

export const ApprovalEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("approval"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: duringCall,
  requestId: z.string(),
  text: z.string(),
  options: z.array(PushOptionSchema),
  expiresAt: z.number(),
  challenge: z.string().optional(),
  requiresSignature: z.boolean().optional(),
  requiresVaultUnlock: z.boolean().optional(),
  tool: z.string().optional(),
  args: z.unknown().optional(),
  recovery: z.unknown().optional(),
  reasonCode: ApprovalReasonCodeSchema.optional(),
  reasonParams: TextParamsSchema.optional(),
  preview: z.string().optional(),
  details: z.string().optional(),
  detailsShortened: z.boolean().optional(),
  recipientsShortened: z.boolean().optional(),
  designing: z.boolean().optional(),
  vault: VaultUseSchema.optional(),
});
export type ApprovalEvent = z.infer<typeof ApprovalEventSchema>;

/** A self-contained fragment that only shows; the texts are the accept button and what stays in the chat. */
export const ApprovalCardSchema = z.object({ html: z.string(), go: z.string(), ok: z.string(), no: z.string() });

export const ApprovalDesignEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("approval-design"),
  at: z.number(),
  sessionId: z.string().optional(),
  requestId: z.string(),
  /** Missing when it could not be drawn: the client shows the call as it came. */
  card: ApprovalCardSchema.optional(),
});
export type ApprovalDesignEvent = z.infer<typeof ApprovalDesignEventSchema>;

export const ApprovalDoneEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("approval-done"),
  at: z.number(),
  sessionId: z.string().optional(),
  requestId: z.string(),
  side: ApprovalSideSchema,
  reason: z.string().optional(),
});
export type ApprovalDoneEvent = z.infer<typeof ApprovalDoneEventSchema>;

export const QuestionEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("question"),
  at: z.number(),
  sessionId: z.string().optional(),
  question: z.string(),
  options: z.array(z.string()),
  questions: z.array(z.object({question: z.string(), options: z.array(z.string()).optional()})).min(1).max(5).optional(),
  expiresAt: z.number().optional(),
});
export type QuestionEvent = z.infer<typeof QuestionEventSchema>;

export const QuestionDoneEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("question-done"),
  sessionId: z.string().optional(),
  questionId: z.number().optional(),
  answer: z.string().optional(),
  expired: z.literal(true).optional(),
});
export type QuestionDoneEvent = z.infer<typeof QuestionDoneEventSchema>;

export const HandoffEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("handoff"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: duringCall,
  handoffId: z.string(),
  message: z.string(),
  expiresAt: z.number(),
});
export type HandoffEvent = z.infer<typeof HandoffEventSchema>;

export const HandoffDoneEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("handoff-done"),
  at: z.number(),
  sessionId: z.string().optional(),
  handoffId: z.string(),
  status: z.enum(["confirmed", "expired", "cancelled"]),
});
export type HandoffDoneEvent = z.infer<typeof HandoffDoneEventSchema>;

export const ViewEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("view"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: duringCall,
  viewId: z.string(),
  title: z.string(),
  code: z.string(),
  format: z.enum(["html", "svg"]),
});
export type ViewEvent = z.infer<typeof ViewEventSchema>;

export const CallEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("call"),
  at: z.number(),
  sessionId: z.string().optional(),
  callId: z.string().optional(),
  audio: z.enum(["ready", "incomplete"]).optional(),
  durationSeconds: z.number(),
  turns: z.array(CallTurnSchema),
  /** How the call ended; absent in calls saved by older servers. */
  ending: CallEndingSchema.optional(),
  /** Start of the recording: a turn or an item is at `at - startedAt` in it. */
  startedAt: z.number().optional(),
  items: z.array(CallItemSchema).optional(),
  initiator: z.string().optional(),
  initiatorKind: z.enum(["routine", "notification", "agent", "user"]).optional(),
  initiatorTitle: z.string().optional(),
});
export type CallEvent = z.infer<typeof CallEventSchema>;

export const SubagentsEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("subagents"),
  at: z.number(),
  sessionId: z.string().optional(),
  active: z.number(),
  items: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type SubagentsEvent = z.infer<typeof SubagentsEventSchema>;

export const SessionsChangedEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("sessions-changed"),
  at: z.number(),
  sessionId: z.string().optional(),
});
export type SessionsChangedEvent = z.infer<typeof SessionsChangedEventSchema>;

export const ReadEventSchema = z.looseObject({
  id: z.number(),
  kind: z.literal("read"),
  at: z.number(),
  sessionId: z.string().optional(),
  through: z.number(),
});
export type ReadEvent = z.infer<typeof ReadEventSchema>;

export const PushEventSchema = z.discriminatedUnion("kind", [
  PushMessageEventSchema,
  NoticeEventSchema,
  CallRequestEventSchema,
  CallLiveEventSchema,
  CallRequestDoneEventSchema,
  ErrorEventSchema,
  RetryEventSchema,
  UserEventSchema,
  ReactionEventSchema,
  ProgressEventSchema,
  TurnStatusEventSchema,
  ApprovalEventSchema,
  ApprovalDesignEventSchema,
  ApprovalDoneEventSchema,
  QuestionEventSchema,
  QuestionDoneEventSchema,
  HandoffEventSchema,
  HandoffDoneEventSchema,
  ViewEventSchema,
  CallEventSchema,
  SubagentsEventSchema,
  SessionsChangedEventSchema,
  ReadEventSchema,
]);
export type PushEvent = z.infer<typeof PushEventSchema>;

export const PendingQuerySchema = z.looseObject({
  since: z.coerce.number().optional(),
  wait: z.coerce.number().optional(),
  epoch: z.string().optional(),
});
export type PendingQuery = z.infer<typeof PendingQuerySchema>;

export const PendingResponseSchema = z.looseObject({
  events: z.array(PushEventSchema),
  cursor: z.number(),
  epoch: z.string(),
  reset: z.literal(true).optional(),
  instanceName: z.string().nullable().optional(),
});
export type PendingResponse = z.infer<typeof PendingResponseSchema>;
