import { z } from "zod";
import { CallTurnSchema } from "./common.js";

export const CallQuerySchema = z.looseObject({
  name: z.string().optional(),
});
export type CallQuery = z.infer<typeof CallQuerySchema>;

export const CallNdjsonEventSchema = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("transcript"), text: z.string() }),
  z.looseObject({ type: z.literal("text"), delta: z.string() }),
  z.looseObject({ type: z.literal("audio"), format: z.literal("wav"), data: z.string() }),
  z.looseObject({ type: z.literal("error"), message: z.string() }),
  z.looseObject({ type: z.literal("done"), text: z.string() }),
]);
export type CallNdjsonEvent = z.infer<typeof CallNdjsonEventSchema>;

export const CallMessageSchema = z.looseObject({
  id: z.string(),
  text: z.string(),
});
export type CallMessage = z.infer<typeof CallMessageSchema>;

export const CallLiveQuerySchema = z.looseObject({
  id: z.string().optional(),
  token: z.string().optional(),
  /** `1`: the app comes back to its call after losing the connection. */
  resumable: z.string().optional(),
  /** Call to come back to; answered with 410 once it is over. */
  resume: z.string().optional(),
});
export type CallLiveQuery = z.infer<typeof CallLiveQuerySchema>;

export const CallLiveServerEventSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("ready"),
    listening: z.boolean(),
    voiceReady: z.boolean(),
    sampleRate: z.number(),
    frameMs: z.number(),
    callId: z.string().optional(),
    /** Only when a device comes back: everything said and done so far. */
    turns: z.array(CallTurnSchema).optional(),
  }),
  /** Heartbeat for a resumable app: several seconds without any event mean a dead connection. */
  z.looseObject({ type: z.literal("ping") }),
  z.looseObject({ type: z.literal("voice-ready") }),
  z.looseObject({ type: z.literal("listening") }),
  z.looseObject({ type: z.literal("speech-pending") }),
  z.looseObject({ type: z.literal("speech-start") }),
  z.looseObject({ type: z.literal("speech-end") }),
  z.looseObject({ type: z.literal("speech-discarded") }),
  z.looseObject({ type: z.literal("interrupted") }),
  z.looseObject({ type: z.literal("transcript"), text: z.string(), at: z.number() }),
  z.looseObject({ type: z.literal("message-start"), id: z.string(), at: z.number() }),
  z.looseObject({
    type: z.literal("text"),
    id: z.string(),
    delta: z.string(),
    at: z.number(),
  }),
  z.looseObject({ type: z.literal("message"), id: z.string(), text: z.string(), at: z.number() }),
  z.looseObject({
    type: z.literal("tool"),
    tool: z.string(),
    detail: z.string(),
    at: z.number(),
  }),
  z.looseObject({ type: z.literal("audio"), format: z.literal("wav"), data: z.string() }),
  z.looseObject({
    type: z.literal("done"),
    text: z.string(),
    messages: z.array(CallMessageSchema),
  }),
  z.looseObject({ type: z.literal("error"), message: z.string() }),
]);
export type CallLiveServerEvent = z.infer<typeof CallLiveServerEventSchema>;

/** JSON frames sent by the client over `/call/live`; microphone audio is raw PCM16LE binary. */
export const CallLiveClientEventSchema = z.looseObject({
  /** `mute`: the microphone was muted after everything sent so far, which ends the sentence. */
  type: z.enum(["interrupt", "mute"]),
});
export type CallLiveClientEvent = z.infer<typeof CallLiveClientEventSchema>;

export const CallAudioQuerySchema = z.looseObject({
  id: z.string(),
});
export type CallAudioQuery = z.infer<typeof CallAudioQuerySchema>;
