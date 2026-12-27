import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { jsonSchema, tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { messageText, toTranscriptMessage } from "../llm/messages.js";
import type { GeneratedMessage } from "../llm/messages.js";
import type { TranscriptMessage } from "../session/store.js";
import { MAX_ATTACHMENT_BYTES, type ChannelDelivery, type DeliveryBubble } from "../gateway/channel.js";
import { gated } from "./context/context.js";
import { recordTurn } from "../session/store.js";
import { defaultSessionId } from "../session/sessions.js";
import { redact } from "../logger.js";
import { currentRunScope, snapshotRunScope } from "./run-scope.js";
import type { ToolContext } from "./context/context.js";

export const SILENT_TOKEN = "[SILENT]";

/** Every spelling a model uses for "send nothing": silence as the whole text or on the
 * first/last line; mid-sentence it is content. */
const SILENT_ALIASES: readonly string[] = [SILENT_TOKEN, "SILENT", "NO_REPLY", "NO REPLY"];

function isSilentToken(line: string): boolean {
  return SILENT_ALIASES.includes(line.trim().toUpperCase());
}

export function isSilentText(text: string): boolean {
  const lines = (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length === 0) return false;
  return isSilentToken(lines[0] as string) || isSilentToken(lines[lines.length - 1] as string);
}

function parseGenerated(raw: string | undefined): GeneratedMessage | undefined {
  if (raw === undefined || raw === "") return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const role = (parsed as { role?: unknown } | null)?.role;
    return role === "assistant" || role === "tool" ? parsed as GeneratedMessage : undefined;
  } catch {
    return undefined;
  }
}

function partsOf(message: GeneratedMessage): Array<Record<string, unknown>> {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
}

function outputIsSilent(output: unknown): boolean {
  if (typeof output !== "object" || output === null) return false;
  const value = (output as Record<string, unknown>)["value"] ?? output;
  return typeof value === "object" && value !== null && (value as Record<string, unknown>)["silent"] === true;
}

/**
 * Removes the silence from a batch before it is stored: the token is a delivery
 * contract, not conversation, so a message that is only the token and its `send_message`
 * call never reach the session. Other work survives.
 */
export function stripSilentMessages(messages: TranscriptMessage[]): TranscriptMessage[] {
  const silentIds = new Set<string>();
  for (const m of messages) {
    const parsed = parseGenerated(m.raw);
    if (parsed === undefined) continue;
    for (const part of partsOf(parsed)) {
      const type = String(part["type"] ?? "");
      const toolName = String(part["toolName"] ?? "");
      const id = String(part["toolCallId"] ?? "");
      if (id === "" || toolName !== "send_message") continue;
      if (type === "tool-result" && outputIsSilent(part["output"])) silentIds.add(id);
    }
  }
  const out: TranscriptMessage[] = [];
  for (const m of messages) {
    const parsed = parseGenerated(m.raw);
    const parts = parsed === undefined ? [] : partsOf(parsed);
    if (m.role === "assistant") {
      const hasToolCall = parts.some((p) => p["type"] === "tool-call");
      if (!hasToolCall) {
        const text = parsed === undefined ? m.content : messageText(parsed);
        if (!isSilentText(text)) out.push(m);
        continue;
      }
      const kept = parts.filter((p) => !(p["type"] === "tool-call" && silentIds.has(String(p["toolCallId"]))));
      if (kept.length === 0) continue;
      out.push(kept.length === parts.length ? m : toTranscriptMessage({ role: "assistant", content: kept }));
      continue;
    }
    if (m.role === "tool" && parts.length > 0) {
      const kept = parts.filter((p) => !(p["type"] === "tool-result" && silentIds.has(String(p["toolCallId"]))));
      if (kept.length === 0) continue;
      out.push(kept.length === parts.length ? m : toTranscriptMessage({ role: "tool", content: kept }));
      continue;
    }
    out.push(m);
  }
  return out;
}

/** Inline button attached to a delivered message (channels that render them). */
export interface DeliveryButton {
  text: string;
  callback_data: string;
}

export interface SendRef {
  fn?: (text: string, buttons?: readonly DeliveryButton[], replyTo?: number) => Promise<ChannelDelivery | void>;
  bubbles?: (bubbles: readonly DeliveryBubble[], replyTo?: number) => Promise<ChannelDelivery | void>;
  used: boolean;
  silent: boolean;
  stagedText?: string;
  context?: string;
  attempted?: boolean;
  pending?: Promise<unknown>;
  /** Called when a delivery flag changes, so a durable checkpoint can follow it. */
  onChange?: () => void;
}

export interface ReactRef {
  fn?: (messageId: number, emoji: string) => Promise<void>;
}

const bubbleSchema = z.object({
  text: z.string().min(1).max(8000).optional(),
  media: z.array(z.string()).optional().describe("Absolute paths of existing files"),
});
const inputSchema = z.object({
  kind: z.enum(["message", "reply", "react"]).describe("Action to deliver. 'message' is the normal one: a new message, used for almost every answer. 'reply' quotes an earlier message only when you answer something other than the message in front of you, or when several messages are open and the quote says which one you mean; answering their latest message never needs a reply. 'react' puts an emoji on a message when a reaction says it better than a message, like an ok or an acknowledgement, or complements one. Required."),
  replyTo: z.union([z.string(), z.number()]).optional().describe("Message id from the [msg:N] tag, required for reply or react. A reply only targets an earlier message, not the one that just opened the turn."),
  emoji: z.string().trim().min(1).max(32).optional().describe("One emoji for a 'react' delivery, when a reaction replaces a message or complements one."),
  bubbles: z.array(bubbleSchema).min(1).max(4).optional().describe("Chat messages in delivery order"),
  text: z.string().min(1).max(8000).optional().describe("Legacy single-message input. Prefer bubbles."),
  context: z.string().max(2000).optional().describe(
    "Automated runs only. Private evidence for the main agent's next turn, also with [SILENT]. Keep the source, decision and remaining action separate from the visible text.",
  ),
});

type SendResult = { delivered: boolean; reason?: string; index?: number; silent?: boolean; queued?: boolean; staged?: boolean; note?: string };
type ValidationFailure = { reason: string; index?: number };
type ValidDelivery = { bubbles: DeliveryBubble[]; replyTo?: number } | { emoji: string; replyTo: number } | { silent: true };
type DeliveryValidation = ValidDelivery | ValidationFailure;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function parseMessageId(value: string | number | undefined): number | undefined {
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

async function attachmentError(path: string, dataDir: string): Promise<string | undefined> {
  if (!isAbsolute(path)) return "path must be absolute";
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) return "path must point to a non-empty file";
    if (info.size > MAX_ATTACHMENT_BYTES) return "file exceeds 50 MB";
    await access(path, constants.R_OK);
  } catch {
    return "file is missing or unreadable";
  }
}

async function validateDelivery(rawInput: unknown, dataDir: string): Promise<DeliveryValidation> {
  const raw = (rawInput ?? {}) as Record<string, unknown>;
  const kind = raw["kind"];
  if (kind !== "message" && kind !== "reply" && kind !== "react") {
    return { reason: "kind must be 'message', 'reply' or 'react'." };
  }
  const parsed = inputSchema.safeParse(kind === "message" ? { ...raw, replyTo: undefined } : raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const index = issue.path[1] ?? (issue.path[0] === "text" ? 0 : undefined);
    return typeof index === "number" ? { index, reason: issue.message } : { reason: issue.message };
  }
  const input = parsed.data;
  const replyTo = kind === "message" ? undefined : parseMessageId(input.replyTo);
  if (kind !== "message" && replyTo === undefined) {
    return { reason: "replyTo (message id) is required for reply or react." };
  }
  if (kind === "react") {
    const emoji = input.emoji;
    if (emoji === undefined || !/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(emoji)
      || [...graphemes.segment(emoji)].length !== 1) return { reason: "A reaction needs one emoji." };
    if (input.text !== undefined || input.bubbles !== undefined) return { reason: "A reaction cannot include message text or bubbles." };
    return { emoji, replyTo: replyTo! };
  }
  return validateBubbles(input, dataDir, replyTo);
}

async function validateBubbles(input: z.infer<typeof inputSchema>, dataDir: string, replyTo?: number): Promise<DeliveryValidation> {
  if (input.bubbles !== undefined && input.text !== undefined) return { reason: "Pass bubbles or legacy text, not both." };
  const legacy = input.bubbles === undefined;
  const bubbles = input.bubbles ?? [{ text: input.text }];
  const validated: DeliveryBubble[] = [];
  for (const [index, bubble] of bubbles.entries()) {
    const raw = bubble.text ?? "";
    const text = legacy ? raw.replace(/\bMEDIA:\S+/g, "") : raw;
    const paths = legacy
      ? Array.from(raw.matchAll(/\bMEDIA:(\S+)/g), ([, path]) => path!)
      : bubble.media ?? [];
    if (bubble.text !== undefined && raw.trim() === "") {
      return { index, reason: "Text must contain a non-whitespace character." };
    }
    if (legacy ? isSilentText(raw) : text.trim() === SILENT_TOKEN) {
      if (input.kind === "message" && bubbles.length === 1 && paths.length === 0) return { silent: true };
      return { index, reason: "[SILENT] must be the only bubble and cannot carry media." };
    }
    if (text.trim() === "" && paths.length === 0) return { index, reason: "A bubble needs text or a file." };
    for (const [fileIndex, path] of paths.entries()) {
      const reason = await attachmentError(path, dataDir);
      if (reason !== undefined) return { index, reason: `File ${fileIndex}: ${reason}.` };
    }
    validated.push({ text: paths.length > 0 && legacy ? text.trim() : text, media: paths });
  }
  return { bubbles: validated, replyTo };
}

async function deliverLegacy(bubbles: readonly DeliveryBubble[], send: NonNullable<SendRef["fn"]>, replyTo?: number): Promise<ChannelDelivery> {
  let status: ChannelDelivery = "delivered";
  for (const bubble of bubbles) {
    const markers = (bubble.media ?? []).map((path) => `MEDIA:${path}`);
    const result = await send([bubble.text, ...markers].filter(Boolean).join("\n"), undefined, replyTo);
    if (result === "failed") return result;
    if (result === "queued") status = result;
  }
  return status;
}

const routineSchema = z.object({
  text: z.string().trim().min(1).max(8000).describe("The result for this turn's channel, or [SILENT]."),
  context: inputSchema.shape.context,
});

export function createRoutineSendTool(ctx: ToolContext, ref: SendRef): Tool {
  return deliveryTool(ctx, ref, true);
}

export function createSendMessageTool(ctx: ToolContext, ref: SendRef): Tool {
  return deliveryTool(ctx, ref);
}

type PendingCall = { ctx: ToolContext; input: unknown; worker: boolean; scope: ReturnType<typeof currentRunScope>; inScope: ReturnType<typeof snapshotRunScope>; resolve: (result: SendResult) => void; reject: (err: unknown) => void };
type Batch = { calls: PendingCall[]; barrier: Promise<void>; release: () => void };
const batches = new WeakMap<SendRef, Batch>();
/** Field that carries the raw arguments of a call whose JSON could not be parsed. */
export const INVALID_JSON = "invalidJson";
const NOTHING_DELIVERED = "Batch rejected: nothing was delivered. Send every message again in the correct format, never mixed with [SILENT].";
const NOT_SENT = "Not delivered: an earlier message in the batch failed. Send only the ones that were not delivered.";
async function prepareCall({ ctx, input, worker, scope }: PendingCall): Promise<DeliveryValidation> {
  try {
    if (INVALID_JSON in ((input ?? {}) as object)) return { reason: "The arguments are not valid JSON." };
    const result = await validateDelivery(worker ? { kind: "message", ...(input as object) } : input, ctx.dataDir);
    if (worker && ("emoji" in result || ("bubbles" in result && (
      result.replyTo || result.bubbles.length !== 1 || result.bubbles[0]!.media?.length
    )))) return { reason: "A routine finishes with one text or [SILENT]." };
    return result;
  } catch (err) {
    return { reason: err instanceof Error ? err.message : String(err) };
  }
}
async function deliverCall(target: SendRef, call: PendingCall, validation: ValidDelivery): Promise<SendResult> {
  const { ctx, input, worker, scope, inScope } = call;
  const context = (input as { context?: unknown } | null)?.context;
  const automated = worker || scope?.routineName !== undefined || scope?.worker === true || scope?.nonInteractive === true;
  const internalContext = automated && typeof context === "string" ? redact(context.trim()) : "";
  return inScope(async () => {
    target.attempted = true;
    target.onChange?.();
    const retryable = (reason: string): SendResult => {
      target.attempted = false;
      target.onChange?.();
      return { delivered: false, reason };
    };
    const result = await gated<SendResult>("send_message", ctx, input, async () => {
      currentRunScope()?.signal?.throwIfAborted();
      if (scope?.voice?.connected && "bubbles" in validation) {
        for (const [index, bubble] of (scope.voice.live ? validation.bubbles : []).entries()) {
          // Files go to the chat, which the call screen shows; their caption is spoken.
          if (bubble.media?.length && await target.bubbles?.([bubble]) === "failed") return retryable(`Bubble ${index} could not be delivered; send only from that one on.`);
          if (bubble.text.trim() !== "") scope.voice.speak(bubble.text);
        }
        target.used = true;
        target.onChange?.();
        return { delivered: scope.voice.live };
      }
      if (worker) {
        const silent = !("bubbles" in validation);
        const text = silent ? SILENT_TOKEN : validation.bubbles[0]!.text;
        target.stagedText = [target.stagedText, text].filter(Boolean).join("\n\n");
        if (internalContext) target.context = [target.context, internalContext].filter(Boolean).join("\n");
        target.silent = silent;
        target.used = !silent;
        target.onChange?.();
        return { delivered: false, silent, staged: true };
      }
      if ("emoji" in validation) {
        const react = (scope?.reactRef ?? ctx.reactRef)?.fn;
        if (react === undefined) return retryable("The channel does not support reactions.");
        try {
          await react(validation.replyTo, validation.emoji);
        } catch {
          return retryable("The channel rejected the reaction or its target.");
        }
        target.used = true;
        target.onChange?.();
        return { delivered: true };
      }
      if (!("bubbles" in validation)) {
        target.silent = true;
        target.onChange?.();
        return { delivered: false, silent: true };
      }
      if (target.bubbles === undefined && target.fn === undefined) {
        return { delivered: false, note: "no delivery channel; put the message in your text output instead" };
      }
      const status = target.bubbles !== undefined
        ? await target.bubbles(validation.bubbles, validation.replyTo)
        : await deliverLegacy(validation.bubbles, target.fn!, validation.replyTo);
      if (status === "failed") return retryable("The channel rejected the delivery.");
      target.used = true;
      target.onChange?.();
      return status === "queued" ? { delivered: false, queued: true } : { delivered: true };
    });
    if (!worker && internalContext && (result.delivered || result.queued || result.silent)) {
      const sessionId = scope?.chatSessionId ?? defaultSessionId(ctx.dataDir);
      await recordTurn(ctx.dataDir, sessionId, [{
        role: "user",
        content: `[context] ${internalContext}`,
        name: "context",
      }]).catch(() => undefined);
    }
    return result;
  });
}
async function processBatch(target: SendRef, batch: Batch): Promise<void> {
  const prepared = await Promise.all(batch.calls.map(prepareCall));
  const valid = prepared.filter((item): item is ValidDelivery => !("reason" in item));
  if (valid.length < prepared.length || (prepared.length > 1 && valid.some((item) => "silent" in item))) {
    const failures = prepared.map((item) => "reason" in item ? item : { reason: NOTHING_DELIVERED });
    for (const [index, call] of batch.calls.entries()) call.resolve({ delivered: false, ...failures[index]! });
    return;
  }
  for (const [index, call] of batch.calls.entries()) {
    // Each success closes the turn, so the next message of the batch reopens it for itself.
    target.used = false;
    const result = await deliverCall(target, call, valid[index]!);
    call.resolve(result);
    if (result.reason === undefined) continue;
    for (const rest of batch.calls) rest.resolve({ delivered: false, reason: NOT_SENT });
    return;
  }
}
async function runBatch(target: SendRef, batch: Batch): Promise<void> {
  if (batches.get(target) === batch) batches.delete(target);
  try {
    await processBatch(target, batch);
  } catch (err) {
    for (const call of batch.calls) call.reject(err);
  } finally {
    if (target.pending === batch.barrier) delete target.pending;
    batch.release();
  }
}
function deliveryTool(ctx: ToolContext, ref: SendRef, worker = false): Tool {
  return tool({
    description: worker
      ? "Close this turn with one text for its channel or [SILENT] for silence. On the final turn after any call, either can include private context for the main agent."
      : "Delivers the complete answer or result in a single call and closes the turn. Finish and verify the work first. " +
      "kind is required and is one of three actions: 'message' sends a new message and is the normal choice for almost every answer; " +
      "'reply' quotes an earlier message, so use it only when the answer points to a message other than the one in front of you, or when several messages are open and the quote says which one you answer; answering the latest message never needs a reply; " +
      "'react' puts an emoji on a message instead of writing, for when a reaction is better than a message like an ok or an acknowledgement, or next to a message when it adds something; " +
      "replyTo (the id from [msg:N]) is required for reply and react, and emoji for react. Pass 1 to 4 bubbles, each with text and/or media. " +
      `When there is nothing to send, pass one bubble containing only "${SILENT_TOKEN}".`,
    // Batch same-step calls and validate them before an attempt is consumed, so a rejected call can be rewritten.
    inputSchema: jsonSchema(worker ? zodSchema(routineSchema).jsonSchema : zodSchema(inputSchema).jsonSchema),
    execute: async (input: unknown): Promise<SendResult> => {
      const scope = currentRunScope();
      const inScope = snapshotRunScope();
      const target = scope?.sendRef ?? ref;
      if (target.attempted || target.used || target.silent) {
        return { delivered: false, reason: "send_message can only be called once per turn." };
      }
      return new Promise<SendResult>((resolve, reject) => {
        const call: PendingCall = { ctx, input, worker, scope, inScope, resolve, reject };
        let batch = batches.get(target);
        if (batch === undefined) {
          let release!: () => void;
          const barrier = new Promise<void>((resolveBarrier) => { release = resolveBarrier; });
          const created: Batch = { calls: [], barrier, release };
          batches.set(target, created);
          target.pending = barrier;
          setTimeout(() => { void runBatch(target, created); }, 0);
          batch = created;
        }
        batch.calls.push(call);
      });
    },
  });
}
