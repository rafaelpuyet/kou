import { z } from "zod";
import {
  type OkResponse,
  OkResponseSchema,
  ApprovalSideSchema,
  TodoAttachmentSchema,
} from "./common.js";

export const TodoRequestSchema = TodoAttachmentSchema.strict().extend({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1),
});

export const MessageRequestSchema = z.strictObject({
  deliveryId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  text: z.string(),
  /** Chat event id this message replies to, when the owner quoted an earlier message. */
  replyTo: z.number().int().positive().optional(),
  /** Task attached to this message, shown as a card in the bubble. */
  todo: TodoRequestSchema.optional(),
  /** Session this message belongs to; omitted means the default session. */
  sessionId: z.string().trim().min(1).optional(),
});
export type MessageRequest = z.infer<typeof MessageRequestSchema>;

export const MessageResponseSchema = OkResponseSchema;
export type MessageResponse = OkResponse;

export const RetryRequestSchema = z.strictObject({
  /** User message event to retry; omitted retries the latest one. */
  userMessageId: z.number().int().positive().optional(),
  /** Error event to clear when retrying; omitted keeps the inferred one. */
  errorId: z.number().int().positive().optional(),
  sessionId: z.string().trim().min(1).optional(),
});
export type RetryRequest = z.infer<typeof RetryRequestSchema>;

export const UploadQuerySchema = z.strictObject({
  name: z.string().optional(),
  caption: z.string().optional(),
  uploadId: z.string().optional(),
  deliveryId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  replyTo: z.coerce.number().int().positive().optional(),
  todo: z.string().optional(),
  sessionId: z.string().trim().min(1).optional(),
});
export type UploadQuery = z.infer<typeof UploadQuerySchema>;

export const LastMessageSchema = z.looseObject({
  id: z.number(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  at: z.string(),
  attachment: z.looseObject({ mime: z.string(), name: z.string() }).optional(),
});
export type LastMessage = z.infer<typeof LastMessageSchema>;

export const SessionSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  default: z.boolean(),
  createdAt: z.string(),
  lastAt: z.string(),
  modelProfile: z.string().optional(),
  unread: z.number().optional(),
  lastMessage: LastMessageSchema.optional(),
});
export type SessionInfo = z.infer<typeof SessionSchema>;

export const SessionsResponseSchema = z.looseObject({
  sessions: z.array(SessionSchema),
});
export type SessionsResponse = z.infer<typeof SessionsResponseSchema>;

export const CreateSessionRequestSchema = z.strictObject({
  name: z.string(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const CreateSessionResponseSchema = z.looseObject({
  session: SessionSchema,
});
export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;

export const RenameSessionRequestSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
});
export type RenameSessionRequest = z.infer<typeof RenameSessionRequestSchema>;

export const RenameSessionResponseSchema = z.looseObject({
  session: SessionSchema,
});
export type RenameSessionResponse = z.infer<typeof RenameSessionResponseSchema>;

export const ReadSessionRequestSchema = z.strictObject({
  id: z.string().trim().min(1),
  through: z.number().int().nonnegative(),
});
export type ReadSessionRequest = z.infer<typeof ReadSessionRequestSchema>;

export const ReadSessionResponseSchema = z.looseObject({
  unread: z.number(),
});
export type ReadSessionResponse = z.infer<typeof ReadSessionResponseSchema>;

export const SetSessionProfileRequestSchema = z.strictObject({
  id: z.string(),
  profile: z.string(),
});
export type SetSessionProfileRequest = z.infer<typeof SetSessionProfileRequestSchema>;

export const SetSessionProfileResponseSchema = z.looseObject({
  session: SessionSchema,
});
export type SetSessionProfileResponse = z.infer<typeof SetSessionProfileResponseSchema>;

export const DeleteSessionRequestSchema = z.strictObject({
  id: z.string(),
});
export type DeleteSessionRequest = z.infer<typeof DeleteSessionRequestSchema>;

export const DeleteSessionResponseSchema = z.looseObject({
  deleted: z.string(),
  defaultId: z.string(),
});
export type DeleteSessionResponse = z.infer<typeof DeleteSessionResponseSchema>;

export const DeletedSessionSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  deletedAt: z.string(),
  /** When it is erased for good. */
  purgeAt: z.string(),
});
export type DeletedSession = z.infer<typeof DeletedSessionSchema>;

export const DeletedSessionsResponseSchema = z.looseObject({
  sessions: z.array(DeletedSessionSchema),
});
export type DeletedSessionsResponse = z.infer<typeof DeletedSessionsResponseSchema>;

export const RestoreSessionRequestSchema = DeleteSessionRequestSchema;
export type RestoreSessionRequest = z.infer<typeof RestoreSessionRequestSchema>;

export const RestoreSessionResponseSchema = z.looseObject({
  session: SessionSchema,
});
export type RestoreSessionResponse = z.infer<typeof RestoreSessionResponseSchema>;

export const PurgeSessionRequestSchema = DeleteSessionRequestSchema;
export type PurgeSessionRequest = z.infer<typeof PurgeSessionRequestSchema>;

export const PurgeSessionResponseSchema = z.looseObject({
  purged: z.string(),
});
export type PurgeSessionResponse = z.infer<typeof PurgeSessionResponseSchema>;

export const UploadResponseSchema = z.looseObject({
  ok: z.literal(true),
  path: z.string(),
  media: z.string(),
});
export type UploadResponse = z.infer<typeof UploadResponseSchema>;

export const MediaQuerySchema = z.looseObject({
  path: z.string(),
});
export type MediaQuery = z.infer<typeof MediaQuerySchema>;

export const TodosQuerySchema = z.looseObject({
  due: z.string().optional(),
});
export type TodosQuery = z.infer<typeof TodosQuerySchema>;

export const TodoSummarySchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  content: z.string().optional(),
  due: z.string().optional(),
  sessionId: z.string().optional(),
});
export type TodoSummary = z.infer<typeof TodoSummarySchema>;

export const TodosResponseSchema = z.looseObject({
  items: z.array(TodoSummarySchema),
});
export type TodosResponse = z.infer<typeof TodosResponseSchema>;

export const QuestionAnswerRequestSchema = z.strictObject({
  id: z.number().int().positive(),
  answer: z.string(),
});
export type QuestionAnswerRequest = z.infer<typeof QuestionAnswerRequestSchema>;

export const ApprovalAnswerRequestSchema = z.strictObject({
  requestId: z.string(),
  side: ApprovalSideSchema,
  signature: z.string().optional(),
  /** The account or card the person picked among those offered. */
  credentialId: z.string().optional(),
  /** An account: do not ask again for it. */
  automatic: z.boolean().optional(),
});
export type ApprovalAnswerRequest = z.infer<typeof ApprovalAnswerRequestSchema>;

export const AnswerRequestSchema = z.union([
  QuestionAnswerRequestSchema,
  z.strictObject({ id: z.number().int().positive(), answers: z.array(z.string().trim().min(1)).min(1).max(5) }),
  z.strictObject({ id: z.number().int().positive(), cancel: z.literal(true) }),
  ApprovalAnswerRequestSchema,
]);
export type AnswerRequest = z.infer<typeof AnswerRequestSchema>;

export const AnswerResponseSchema = z.looseObject({
  ok: z.literal(true),
});
export type AnswerResponse = z.infer<typeof AnswerResponseSchema>;

export const AnswerAudioQuerySchema = z.looseObject({
  id: z.coerce.number(),
  name: z.string(),
});
export type AnswerAudioQuery = z.infer<typeof AnswerAudioQuerySchema>;

export const AnswerAudioResponseSchema = z.looseObject({
  ok: z.literal(true),
  answer: z.string(),
});
export type AnswerAudioResponse = z.infer<typeof AnswerAudioResponseSchema>;
