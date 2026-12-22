// Turn continuation and wrap-up: bounded extra rounds and empty-text nudges.
import type { LanguageModel, LanguageModelCallStartEvent, ModelMessage } from "ai";
import { processEnv } from "../../env.js";
import type { LoopContext } from "../../gateway/index.js";
import { log } from "../../logger.js";
import { runContinue, runWrapUp } from "../../llm/loop.js";
import { toTranscriptMessage } from "../../llm/messages.js";
import type { GeneratedMessage } from "../../llm/messages.js";
import type { CompactionContext } from "../../session/compaction.js";
import type { TranscriptMessage } from "../../session/index.js";
import type { SendRef } from "../../tools/send-message.js";
import { turnClosed } from "../../tools/run-scope.js";

/** Persists one batch the moment it is produced: the runner owns the session. */
export type Report = (messages: TranscriptMessage[]) => Promise<void>;

/** Iteration cap hit: one toolless summary call before returning control. */
export async function maybeWrapUp(
  model: LanguageModel,
  convo: ModelMessage[],
  systemPrompt: string,
  ctx: Pick<LoopContext, "signal" | "onPhase" | "onActivity">,
  report: Report,
  onModelCall: (request: LanguageModelCallStartEvent) => void,
  reasoning?: CompactionContext["reasoning"],
): Promise<string> {
  ctx.signal.throwIfAborted();
  let text = "The turn reached its round limit.";
  try {
    const summary = (await runWrapUp({
      model, messages: convo, system: systemPrompt, abortSignal: ctx.signal,
      onPhase: ctx.onPhase, onActivity: ctx.onActivity, onModelCall,
      ...(reasoning !== undefined ? { reasoning } : {}),
    })).trim();
    if (summary !== "") text = summary;
  } catch (err) {
    ctx.signal.throwIfAborted();
    log.warn("[turn] could not summarize the turn at its round limit", err);
  }
  await report([toTranscriptMessage({ role: "assistant", content: text })]);
  return text;
}

/** Empty text after tool work: nudge the model to continue. */
export async function maybeContinueIfEmpty(
  model: LanguageModel,
  convo: ModelMessage[],
  systemPrompt: string,
  ctx: Pick<LoopContext, "signal" | "onPhase" | "onActivity">,
  textSoFar: string,
  report: Report,
  onModelCall: (request: LanguageModelCallStartEvent) => void,
  reasoning?: CompactionContext["reasoning"],
): Promise<string> {
  const cont = await runContinue({
    model,
    messages: convo,
    system: systemPrompt,
    abortSignal: ctx.signal,
    onPhase: ctx.onPhase,
    onActivity: ctx.onActivity,
    onModelCall,
    ...(reasoning !== undefined ? { reasoning } : {}),
  });
  const t = cont.text.trim();
  if (t === "") return textSoFar;
  await report(cont.messages.map((msg) => toTranscriptMessage(msg as unknown as GeneratedMessage)));
  return t;
}

/** Cap on rounds for a model that never attempts delivery. */
export const MAX_CONTINUATIONS = 10;

/** Added to the system prompt when a model call retries a cut attempt: the retry carries the
 * generated context, so no work is replayed and nothing already received is re-emitted. */
export const RETRY_CONTINUE_INSTRUCTION =
  "A previous attempt of this turn was cut off by the model service. Everything already delivered and " +
  "done is in the conversation above: continue from where it stopped, and do not send a message the " +
  "person already received.";

/** Spellings that mean "no cap": mirrors KOU_MAX_ITERATIONS. */
const NO_CAP_CONTINUATIONS = new Set(["none", "null", "unlimited", "infinite", "infinity", "inf", "∞"]);

/** Continuation rounds per TURN; KOU_MAX_CONTINUATIONS overrides the default. */
export function resolveMaxContinuations(overrides: NodeJS.ProcessEnv = processEnv()): number {
  const raw = (overrides["KOU_MAX_CONTINUATIONS"] ?? "").trim().toLowerCase();
  if (raw === "") return MAX_CONTINUATIONS;
  if (NO_CAP_CONTINUATIONS.has(raw) || raw === "0" || raw === "-1") return Number.MAX_SAFE_INTEGER;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : MAX_CONTINUATIONS;
}

export interface ContinuationBudget {
  used: number;
  max: number;
}

export async function enforceContinuation(
  textSoFar: string,
  sendRef: SendRef,
  budget: ContinuationBudget,
  outOfRounds: () => boolean,
  next: () => Promise<string>,
): Promise<string> {
  let text = textSoFar;
  while (!outOfRounds() && budget.used < budget.max && !turnClosed(sendRef) && !sendRef.attempted) {
    budget.used += 1;
    const continued = (await next()).trim();
    if (continued !== "") text = continued;
  }
  if (!outOfRounds() && !turnClosed(sendRef) && !sendRef.attempted) {
    log.warn(`[enforce] continuation cap (${budget.used}) reached without a delivery attempt; ending the turn`);
  }
  return text;
}
