import type { DeviceStore } from "../push/devices.js";
import type { CallTurn } from "../push/queue.js";

export interface LiveCallRecord {
  id: string;
  startedAt: number;
  endedAt: number;
  turns: CallTurn[];
  audio?: "ready" | "incomplete";
  chatSessionId?: string;
  ending: "hangup" | "interrupted";
}

export type CallOwner = import("./channel-state.js").VoiceChannel;

export interface LiveCallIdentity {
  owner?: CallOwner;
  id: string;
  initiator: string;
  context?: string;
  /** Chat session that owns the call's turns; absent falls back to the default session. */
  chatSessionId?: string;
}

export interface VoiceTurn {
  channel?: CallOwner;
  sessionId?: string;
  chatSessionId?: string;
  /** The text is a note from Kou, not what the person said. */
  note?: true;
  signal: AbortSignal;
  onTextDelta: (delta: string) => void;
  onMessage?: (text: string) => void;
  onToolInputDelta?: (toolName: string, delta: string, id: string) => void;
  onProgress?: (ev: { tool: string; detail: string }) => void;
}

export interface LiveCallOptions {
  devices: DeviceStore;
  /** Consumes a single-use ticket issued for the call WebSocket; null when invalid. */
  consumeTicket?: (ticket: string) => string | null;
  dataDir?: string;
  /** Resolves the requested chat session (blank = default) to a real session id. */
  resolveSession?: (id?: string) => string;
  isRinging?: (id: string) => boolean;
  isRingingAny?: () => boolean;
  accept?: (id: string) => LiveCallIdentity | undefined;
  transcribe: (audio: Uint8Array, name: string) => Promise<string | null>;
  turn: (text: string, run: VoiceTurn) => Promise<string>;
  speak: (text: string) => Promise<Uint8Array>;
  /** Language of the voice. */
  language?: () => string;
  /** The person said something, starting at `since`. */
  onSpeech?: (id: string, said: string, since: number) => void;
  /** Load the local voice and transcription while the caller is still connecting, before the
   *  first sentence. Runs again on every connection so an idle-stopped model is restarted. */
  warmVoice?: () => Promise<void>;
  /** Keeps local voice models loaded for the life of a connection. */
  holdVoiceModels?: () => () => void;
  /** Test seam: how long a call waits for a device that lost its connection. */
  returnMs?: number;
  onOpen?: (call: LiveCallIdentity) => void;
  onCall?: (call: LiveCallRecord) => void;
  onHangUp?: (id: string) => void;
}
