import { z } from "zod";

export const DictationTranscribeRequestSchema = z.strictObject({
  audioBase64: z.string(),
  filename: z.string().optional(),
  preview: z.boolean().optional(),
});
export type DictationTranscribeRequest = z.infer<typeof DictationTranscribeRequestSchema>;

export const DictationFocusRequestSchema = z.strictObject({
  window: z.int().positive(),
});
export type DictationFocusRequest = z.infer<typeof DictationFocusRequestSchema>;

export const DictationTypeRequestSchema = z.strictObject({
  text: z.string(),
  continuation: z.boolean().optional(),
  window: z.int().positive().optional(),
});
export type DictationTypeRequest = z.infer<typeof DictationTypeRequestSchema>;

export const VoicePrepareRequestSchema = z.strictObject({
  sttModel: z.string().optional(),
  tts: z.boolean().optional(),
});
export type VoicePrepareRequest = z.infer<typeof VoicePrepareRequestSchema>;

export const MemoryPrepareRequestSchema = z.strictObject({
  embedderModel: z.string().optional(),
  rerankerModel: z.string().optional(),
  reranker: z.boolean().optional(),
});
export type MemoryPrepareRequest = z.infer<typeof MemoryPrepareRequestSchema>;

/** Draft settings stay open: the handler merges the fields it knows over the saved ones. */
const DraftSettingsSchema = z.record(z.string(), z.unknown());

export const VoiceTestRequestSchema = z.strictObject({
  text: z.string(),
  settings: DraftSettingsSchema.optional(),
});
export type VoiceTestRequest = z.infer<typeof VoiceTestRequestSchema>;

export const VoiceTestTranscribeRequestSchema = z.strictObject({
  audioBase64: z.string(),
  filename: z.string().optional(),
  settings: DraftSettingsSchema.optional(),
});
export type VoiceTestTranscribeRequest = z.infer<typeof VoiceTestTranscribeRequestSchema>;
