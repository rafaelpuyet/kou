// Channel contract: the loop never knows which channel it is talking to.
import type { NoticeCode, ProgressOutcome, TextParams } from "@kou/protocol";
import type { PreApprovalRequest, PreApprover } from "../tools/context/context.js";
import type { ApprovalAnswer } from "../tools/policy.js";
import type { AskOutcome, AskQuestion } from "../tools/ask-user.js";
import type { TurnError } from "./turn-error.js";

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export type TurnPhase = "thinking" | "retrying" | "tool" | "subagent" | "approval" | "delivering";
export type TurnStatus = { turnId: string; phase?: TurnPhase; detail?: string; sessionId?: string } & (
  | { state: "started"; sourceMessage?: string }
  | { state: "done" }
  | { state: "running"; phase: TurnPhase }
  | { state: "failed"; reason: string }
);

export interface Incoming {
  id: string;
  user: string;
  channel: string;
  text: string;
  /** Set for harness-injected messages (a subagent result), so the turn is not mistaken for
   * the user's. */
  name?: string;
  /** Note from Kou stored right before the message. */
  preface?: { name: string; content: string };
  /** Message id in the active channel's conversation. */
  messageId?: number;
  clarificationId?: number;
  /** It waited for a call: it runs in order, after what the call left running. */
  afterCall?: boolean;
  /** Chat event id the owner replied to, plus a readable rendering of that message's content. */
  replyTo?: number;
  replyContent?: string;
  /** Task the owner attached to the message from their task list. */
  todo?: { id: string; title: string; due?: string };
  signal?: AbortSignal;
  voice?: import("./call/channel-state.js").VoiceChannel;
  sessionId?: string;
  /** Live assistant text for a call; a normal chat message leaves it unset. */
  onTextDelta?: (delta: string) => void;
  /** Raw tool arguments while the model generates a call; only the voice route uses it. */
  onToolInputDelta?: (toolName: string, delta: string, id: string) => void;
}

export interface Outgoing {
  user: string;
  channel: string;
  text: string;
  sessionId?: string;
  buttons?: Array<{ text: string; callback_data: string }>;
  /** A local file that goes with the message. The channel that can send attachments exposes it
   * scope; one that does not, ignores it. */
  attachment?: { path: string };
  media?: readonly string[];
  bubbles?: readonly DeliveryBubble[];
  /** When it entered the pending list: an item older than the window is abandoned. */
  queuedAt?: number;
  /** Message id in the active conversation this delivery quotes. */
  replyTo?: number;
  /** A message from the harness about the turn (it failed, it stopped), not an answer from the
   * model. Channels that can tell them apart should not dress it as a reply. */
  notice?: boolean;
  /** Stable key and values for a notice, so each client can show localized copy. */
  noticeCode?: NoticeCode;
  noticeParams?: TextParams;
}

/** A turn failure, with its outputs: the phone draws it as a card, not as text. */
export type ChannelErrorSource = { userMessageId?: number; sessionId?: string };
export type ChannelErrorFn = (error: TurnError, source?: ChannelErrorSource) => void | Promise<void>;

export interface DeliveryBubble {
  text: string;
  media?: readonly string[];
}

/** Live progress event during turn: one tool call, never its result. */
export interface ProgressEvent {
  outcome?: ProgressOutcome;
  tool: string;
  detail: string;
  sessionId?: string;
}

export type ChannelDelivery = "delivered" | "queued" | "failed";

type ChannelApprovalFn = (
  user: string,
  req: PreApprovalRequest,
  signal?: AbortSignal,
  sessionId?: string,
) => Promise<ApprovalAnswer>;

/** Per-run approver bound to the owning chat session; without an interactive channel every
 *  request resolves unavailable instead of hanging. */
export function channelPreApprover(channels: readonly Channel[], sessionId: string, signal?: AbortSignal): PreApprover {
  const channel = channels.find((candidate) => candidate.requestApproval !== undefined);
  const approve = channel?.requestApproval;
  if (channel === undefined || approve === undefined) return () => Promise.resolve("unavailable");
  return (req: PreApprovalRequest) => approve.call(channel, "owner", req, signal, sessionId);
}

export interface Channel {
  turnStatus?(event: TurnStatus): void;
  readonly name: string;
  /** Releases timers/watchers (shutdown). */
  stop?: () => void | Promise<void>;
  send: (out: Outgoing) => Promise<ChannelDelivery | void>;
  sendBubbles?: (out: Outgoing & { bubbles: readonly DeliveryBubble[] }) => Promise<ChannelDelivery | void>;
  supportsReplies?: boolean;
  receive: (handler: (incoming: Incoming) => Promise<void>) => void;
  progress?: (user: string, ev: ProgressEvent) => Promise<void> | void;
  /** Approval prompt on the channel (same request shape the policy produces). */
  requestApproval?: ChannelApprovalFn;
  ask?: (question: AskQuestion, signal?: AbortSignal, sessionId?: string) => Promise<AskOutcome>;
  react?: (user: string, messageId: number, emoji: string) => Promise<void>;
  /** A view is content, not a message: it is drawn full width, without a bubble. */
  showView?: (view: { title: string; code: string; format: "html" | "svg"; sessionId?: string }) => void | Promise<void>;
  /** Registers the resolver for a choice-button press. */
  onAnswer?: (handler: (user: string, data: string) => boolean) => void;
  startTyping?: (user: string) => () => void;
  stopTyping?: (user: string) => void;
  /** Closes per-user progress state (e.g. the live progress bubble). */
  resetProgress?: (user?: string) => void | Promise<void>;
  /** The turn failure with its code and outputs. A channel that does not implement it receives the
   * usual text notice (`turnFailedNotice`), like a text-only channel. */
  error?: ChannelErrorFn;
}
