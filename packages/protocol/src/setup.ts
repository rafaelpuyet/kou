import { z } from "zod";
import { SessionSchema } from "./messages.js";

export const SetupSessionSchema = z.strictObject({
  name: z.string().trim().min(1).max(60).regex(/^[^\u0000-\u001f\u007f]*$/),
  /** What the session has to know from the start; the person can read and change it. */
  context: z.string().trim().max(4000).optional(),
});
export type SetupSession = z.infer<typeof SetupSessionSchema>;

export const SetupDownloadSchema = z.looseObject({
  id: z.enum(["tts", "stt", "embedder", "reranker"]),
  state: z.enum(["idle", "downloading", "ready", "error"]),
  /** From 0 to 1; null while the size is unknown. */
  progress: z.number().nullable(),
  /** Its turn has not come yet. */
  queued: z.boolean().optional(),
  error: z.string().optional(),
});
export type SetupDownload = z.infer<typeof SetupDownloadSchema>;

export const SetupStateSchema = z.looseObject({
  /** What is left: choose a model, decide the sessions, or nothing. */
  step: z.enum(["model", "sessions", "done"]),
  model: z.looseObject({ provider: z.string(), model: z.string() }).nullable(),
  downloads: z.array(SetupDownloadSchema),
});
export type SetupState = z.infer<typeof SetupStateSchema>;

/** No sessions means going on with the one every installation starts with. */
export const SetupFinishRequestSchema = z.strictObject({
  sessions: z.array(SetupSessionSchema).max(8).optional(),
});
export type SetupFinishRequest = z.infer<typeof SetupFinishRequestSchema>;

export const SetupFinishResponseSchema = z.looseObject({
  state: SetupStateSchema,
  /** The accepted sessions, in the order they were sent. */
  sessions: z.array(SessionSchema),
});
export type SetupFinishResponse = z.infer<typeof SetupFinishResponseSchema>;
