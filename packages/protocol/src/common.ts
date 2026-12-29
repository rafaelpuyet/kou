import { z } from "zod";

/** Error body returned by every gateway endpoint on failure. */
export const ErrorResponseSchema = z.looseObject({
  error: z.string(),
  code: z.string().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export const OkResponseSchema = z.looseObject({
  ok: z.literal(true),
});
export type OkResponse = z.infer<typeof OkResponseSchema>;

export const AttachmentSchema = z.looseObject({
  path: z.string(),
  mime: z.string(),
  name: z.string(),
  bytes: z.number().optional(),
});
export type PushAttachment = z.infer<typeof AttachmentSchema>;

/** Task the owner attached to a message from their task list. */
export const TodoAttachmentSchema = z.looseObject({
  id: z.string().min(1),
  title: z.string(),
  due: z.string().nullable().optional(),
});
export type TodoAttachment = z.infer<typeof TodoAttachmentSchema>;

export const MessageButtonSchema = z.looseObject({
  text: z.string(),
  callback_data: z.string(),
});
export type MessageButton = z.infer<typeof MessageButtonSchema>;

export const ApprovalSideSchema = z.enum(["once", "always", "no"]);
export type ApprovalSide = z.infer<typeof ApprovalSideSchema>;

export const PushOptionSchema = z.looseObject({
  id: ApprovalSideSchema,
  text: z.string(),
});
export type PushOption = z.infer<typeof PushOptionSchema>;

export const TurnErrorCodeSchema = z.enum([
  "timeout",
  "network",
  "auth",
  "rate_limit",
  "model",
  "free_model",
  "server",
  "unknown",
]);
export type TurnErrorCode = z.infer<typeof TurnErrorCodeSchema>;

export const TurnErrorActionSchema = z.enum(["retry", "model"]);
export type TurnErrorAction = z.infer<typeof TurnErrorActionSchema>;

export const TurnPhaseSchema = z.enum(["thinking", "retrying", "tool", "subagent", "approval", "delivering"]);
export type TurnPhase = z.infer<typeof TurnPhaseSchema>;

/** Values interpolated into a localized copy key by each client. */
export const TextParamsSchema = z.record(z.string(), z.union([z.string(), z.number()]));
export type TextParams = z.infer<typeof TextParamsSchema>;

/** Stable keys for system notices; clients resolve them to localized copy. */
export const NoticeCodeSchema = z.enum(["model.unavailable", "routine.retry", "routine.exhausted", "approval.expired", "approval.failed", "call.started", "vault.login", "vault.card"]);
export type NoticeCode = z.infer<typeof NoticeCodeSchema>;

/** What the shop's page said about a payment; `unknown` is that it did not make it clear. */
export const PaymentResultSchema = z.enum(["paid", "rejected", "unknown"]);
export type PaymentResult = z.infer<typeof PaymentResultSchema>;

/** Why an approval was requested; the client renders the localized sentence. */
export const ApprovalReasonCodeSchema = z.enum([
  "tool.ask",
  "command.ask",
  "mcp.ask",
  "mcp.ask-global",
  "vault.login",
  "vault.card",
  "vault.ask",
  "generic",
]);
export type ApprovalReasonCode = z.infer<typeof ApprovalReasonCodeSchema>;

/** Built-in routine titles the clients translate instead of showing the server label. */
export const RoutineTitleCodeSchema = z.enum([
  "dreaming",
  "journal-close",
  "morning-briefing",
  "urgent-notice",
  "todo-review",
]);
export type RoutineTitleCode = z.infer<typeof RoutineTitleCodeSchema>;

export const TurnStatusSchema = z.looseObject({
  turnId: z.string(),
  sessionId: z.string().optional(),
  state: z.enum(["started", "running", "done", "failed"]),
  phase: TurnPhaseSchema.optional(),
  detail: z.string().optional(),
  sourceMessage: z.string().optional(),
  reason: z.string().optional(),
});
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

export const CallTurnSchema = z.union([
  z.looseObject({
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    at: z.number(),
  }),
  z.looseObject({
    role: z.literal("tool"),
    text: z.string(),
    tool: z.string(),
    detail: z.string(),
    at: z.number(),
  }),
]);
export type CallTurn = z.infer<typeof CallTurnSchema>;

/** What was sent during a call; the event `id` holds it. */
export const CallItemSchema = z.looseObject({
  id: z.number(),
  kind: z.enum(["message", "view", "approval", "handoff", "progress"]),
  at: z.number(),
  title: z.string().optional(),
});
export type CallItem = z.infer<typeof CallItemSchema>;

export const CallEndingSchema = z.enum(["hangup", "interrupted", "unanswered"]);

export const CallOriginSchema = z.looseObject({
  initiator: z.string(),
  initiatorKind: z.enum(["routine", "notification", "agent", "user"]).optional(),
  initiatorTitle: z.string().optional(),
});
export type CallOrigin = z.infer<typeof CallOriginSchema>;
