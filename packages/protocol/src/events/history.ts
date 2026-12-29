import { z } from "zod";
import {
  ApprovalReasonCodeSchema,
  AttachmentSchema,
  CallEndingSchema,
  CallItemSchema,
  CallTurnSchema,
  NoticeCodeSchema,
  PushOptionSchema,
  TextParamsSchema,
  TodoAttachmentSchema,
  TurnErrorActionSchema,
  TurnErrorCodeSchema,
} from "../common.js";
import { ApprovalCardSchema, ProgressOutcomeSchema, QuestionEventSchema, TurnStatusEventSchema, VaultUseSchema } from "./push.js";

export const HistoryApprovalSchema = z.looseObject({
  requestId: z.string(),
  text: z.string(),
  options: z.array(PushOptionSchema),
  callId: z.string().optional(),
  at: z.string(),
  expiresAt: z.string(),
  challenge: z.string().optional(),
  requiresSignature: z.boolean().optional(),
  requiresVaultUnlock: z.boolean().optional(),
  tool: z.string().optional(),
  reasonCode: ApprovalReasonCodeSchema.optional(),
  reasonParams: TextParamsSchema.optional(),
  preview: z.string().optional(),
  details: z.string().optional(),
  detailsShortened: z.boolean().optional(),
  recipientsShortened: z.boolean().optional(),
  designing: z.boolean().optional(),
  card: ApprovalCardSchema.optional(),
  vault: VaultUseSchema.optional(),
});
export type HistoryApproval = z.infer<typeof HistoryApprovalSchema>;

const historyBase = {
  id: z.number(),
  text: z.string(),
  at: z.string(),
  /** Call during which it was sent. */
  callId: z.string().optional(),
};

export const UserHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("user"),
  uploadId: z.string().optional(),
  kind: z.literal("user"),
  attachment: AttachmentSchema.optional(),
  attachments: z.array(AttachmentSchema).optional(),
  replyTo: z.number().optional(),
  todo: TodoAttachmentSchema.optional(),
  reaction: z.string().optional(),
});
export type UserHistoryMessage = z.infer<typeof UserHistoryMessageSchema>;

export const MessageHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("assistant"),
  kind: z.literal("message"),
  attachment: AttachmentSchema.optional(),
  attachments: z.array(AttachmentSchema).optional(),
  replyTo: z.number().optional(),
  reaction: z.string().optional(),
});
export type MessageHistoryMessage = z.infer<typeof MessageHistoryMessageSchema>;

export const NoticeHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("assistant"),
  kind: z.literal("notice"),
  code: NoticeCodeSchema.optional(),
  params: TextParamsSchema.optional(),
});
export type NoticeHistoryMessage = z.infer<typeof NoticeHistoryMessageSchema>;

export const ErrorHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("assistant"),
  kind: z.literal("error"),
  code: TurnErrorCodeSchema,
  retryable: z.boolean(),
  actions: z.array(TurnErrorActionSchema),
  userMessageId: z.number().optional(),
});
export type ErrorHistoryMessage = z.infer<typeof ErrorHistoryMessageSchema>;

export const ProgressHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("tool"),
  kind: z.literal("progress"),
  outcome: ProgressOutcomeSchema.optional(),
  tool: z.string(),
  detail: z.string(),
});
export type ProgressHistoryMessage = z.infer<typeof ProgressHistoryMessageSchema>;

export const CallHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("assistant"),
  kind: z.literal("call"),
  durationSeconds: z.number(),
  turns: z.array(CallTurnSchema),
  ending: CallEndingSchema.optional(),
  startedAt: z.number().optional(),
  items: z.array(CallItemSchema).optional(),
  callId: z.string().optional(),
  audio: z.enum(["ready", "incomplete"]).optional(),
  initiator: z.string().optional(),
  initiatorKind: z.enum(["routine", "notification", "agent", "user"]).optional(),
  initiatorTitle: z.string().optional(),
});
export type CallHistoryMessage = z.infer<typeof CallHistoryMessageSchema>;

export const QuestionHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("assistant"),
  kind: z.literal("question"),
  question: z.string(),
  options: z.array(z.string()),
  questions: z.array(z.object({question: z.string(), options: z.array(z.string()).optional()})).min(1).max(5).optional(),
  expiresAt: z.number().optional(),
  closed: z.boolean(),
  answer: z.string().optional(),
  expired: z.literal(true).optional(),
});
export type QuestionHistoryMessage = z.infer<typeof QuestionHistoryMessageSchema>;

export const HandoffHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("assistant"),
  kind: z.literal("handoff"),
  handoffId: z.string(),
  message: z.string(),
  expiresAt: z.number(),
  closed: z.boolean(),
  status: z.enum(["confirmed", "expired", "cancelled"]).optional(),
});
export type HandoffHistoryMessage = z.infer<typeof HandoffHistoryMessageSchema>;

export const ViewHistoryMessageSchema = z.looseObject({
  ...historyBase,
  role: z.literal("assistant"),
  kind: z.literal("view"),
  viewId: z.string(),
  title: z.string(),
  code: z.string(),
  format: z.enum(["html", "svg"]),
});
export type ViewHistoryMessage = z.infer<typeof ViewHistoryMessageSchema>;

export const HistoryMessageSchema = z.discriminatedUnion("kind", [
  UserHistoryMessageSchema,
  MessageHistoryMessageSchema,
  NoticeHistoryMessageSchema,
  ErrorHistoryMessageSchema,
  ProgressHistoryMessageSchema,
  CallHistoryMessageSchema,
  QuestionHistoryMessageSchema,
  HandoffHistoryMessageSchema,
  ViewHistoryMessageSchema,
]);
export type HistoryMessage = z.infer<typeof HistoryMessageSchema>;

export const HistoryQuerySchema = z.looseObject({
  limit: z.coerce.number().optional(),
  before: z.coerce.number().optional(),
  epoch: z.string().optional(),
  sessionId: z.string().optional(),
});
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>;

export const HistoryResponseSchema = z.looseObject({
  messages: z.array(HistoryMessageSchema),
  approvals: z.array(HistoryApprovalSchema),
  questions: z.array(QuestionEventSchema),
  cursor: z.number(),
  epoch: z.string(),
  before: z.number().nullable(),
  sessionId: z.string().optional(),
  turn: TurnStatusEventSchema.nullable().optional(),
  /** Call open in this session on any device; messages sent meanwhile wait for it to end. */
  call: z.string().nullable().optional(),
});
export type HistoryResponse = z.infer<typeof HistoryResponseSchema>;
