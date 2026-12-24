import type { ModelMessage } from "ai";
import type { SavedCall } from "../llm/resume.js";
import type {
  TurnCheckpoint,
  TurnCheckpointSink,
  TurnCheckpointStore,
  TurnDeliveryFlags,
} from "../session/turn-checkpoints.js";
// Gateway: one turn at a time per conversation; a new message aborts the running turn.
import type { TranscriptMessage } from "../session/index.js";
import type { Channel, ChannelDelivery, DeliveryBubble, Incoming, ProgressEvent, TurnPhase } from "./channel.js";
import type { PreApprover } from "../tools/context/context.js";
import type { AskOutcome, AskQuestion } from "../tools/ask-user.js";
import type { DeliveryButton } from "../tools/send-message.js";
import type { CompactionJob } from "../agent/preflight.js";
import type { TurnMetrics } from "./gateway-metrics.js";

export interface LoopContext {
  user: string;
  signal: AbortSignal;
  /** Session id for this turn; omitted or "" = the profile's single conversation. */
  sessionId?: string;
  /** Owning chat session when it differs from sessionId (a worker subagent). */
  chatSessionId?: string;
  /** Named model profile for this run (subagents); absent = the session's profile or default. */
  profile?: string;
  onProgress?: (p: ProgressEvent) => void;
  onPhase?: (phase: TurnPhase, toolName?: string) => void;
  /** Each part the model streams: a long answer is not an idle turn. */
  onActivity?: () => void;
  /** Each batch of turn messages, reported as it is produced so it persists before the close. */
  onMessages?: (messages: TranscriptMessage[]) => void | Promise<void>;
  afterClose?: (compact: CompactionJob) => void;
  /** The runner already stored this turn's user message: the prompt must not carry it twice. */
  userMessageStored?: boolean;
  storedUserText?: string;
  /** Delivers a single legacy message. */
  deliver?: (text: string, buttons?: readonly DeliveryButton[]) => Promise<void>;
  deliverBubbles?: (bubbles: readonly DeliveryBubble[], replyTo?: number) => Promise<ChannelDelivery | void>;
  /** Draws a view in the channel, outside the bubble thread. */
  showView?: (view: { title: string; code: string; format: "html" | "svg" }) => void | Promise<void>;
  /** Optional observer of private text while the model streams. */
  onTextDelta?: (delta: string) => void;
  /** Optional observer of raw tool arguments while the model streams. */
  onToolInputDelta?: (toolName: string, delta: string, id: string) => void;
  /** True during a voice call: the prompt changes to short spoken turns and the call route does
   * the voice, so the agent must not call `speak` itself. */
  call?: boolean;
  voice?: Incoming["voice"];
  /** Question and answer path (`clarify`); without it the tool has no one to ask. */
  ask?: (question: AskQuestion, signal?: AbortSignal) => Promise<AskOutcome>;
  setCallWaiting?: (waiting: boolean) => void;
  /** Interactive approver for this run; without it the process-wide one applies. */
  approver?: PreApprover;
  react?: (messageId: number, emoji: string) => Promise<void>;
  metrics?: Pick<TurnMetrics, "steps" | "toolCalls" | "model">;
  /** Durable progress of this run; survives only an unexpected death of the process. */
  /** Lets the gateway know when the turn is a call. */
  watchCall?: (inCall: () => boolean) => void;
  checkpoint?: TurnCheckpointSink;
  /** State from a checkpoint written by a previous process. */
  resume?: {
    messages?: ModelMessage[];
    calls?: SavedCall[];
    delivery?: TurnDeliveryFlags;
    /** A crash cut the call this turn was in. */
    call?: boolean;
  };
}

export interface LoopResult {
  text: string;
  messages?: TranscriptMessage[];
  /** Total output tokens generated during this turn (for review cadence). */
  outputTokens?: number;
  end?: "limit" | "failed";
}

export type LoopFn = (text: string, ctx: LoopContext) => Promise<string | LoopResult>;
export type BeforeTurn = (ctx: LoopContext) => Promise<TranscriptMessage[]>;

export type TraceFn = (kind: string, detail: string) => void | Promise<void>;

export type ResumedTurnObserver = (
  checkpoint: TurnCheckpoint,
  result: { ok: boolean; error?: unknown },
) => void | Promise<void>;

export interface GatewayOptions {
  channels: Channel[];
  handle: LoopFn;
  session?: { recordTurn(messages: TranscriptMessage[], sessionId: string): Promise<unknown> };
  trace?: TraceFn;
  metricsDir?: string;
  /** Resolves a requested session id (omitted/blank = default) to a real one. */
  resolveSession?: (id?: string) => string;
  afterTurn?: (turn: TranscriptMessage[], ctx: LoopContext) => void | Promise<void>;
  /** Feed output tokens from a completed turn so the review cadence accumulates. */
  addOutputTokens?: (n: number, sessionId?: string) => void;
  /** Force a review now (called on compaction). */
  forceReview?: (ctx: LoopContext) => Promise<void>;
  /** One clock (ms) shared by every `clarify` question of a turn; <= 0 = no limit. */
  questionTimeoutMs?: number;
  /** Durable turn checkpoints: a turn cut by the process dying resumes on the next start. */
  turnStore?: TurnCheckpointStore;
}
