// Turn continuation and wrap-up: bounded extra rounds and empty-text nudges.
import type { LanguageModel, LanguageModelCallStartEvent, ModelMessage, ToolSet } from "ai";
import { processEnv } from "../../env.js";
import type { LoopContext } from "../../gateway/index.js";
import { log } from "../../logger.js";
import { runWrapUp } from "../../llm/loop.js";
import { toTranscriptMessage } from "../../llm/messages.js";
import type { CompactionContext } from "../../session/compaction.js";
import type { TranscriptMessage } from "../../session/index.js";
import type { SendRef } from "../../tools/send-message.js";
import { turnClosed } from "../../tools/run-scope.js";

/** Persists one batch the moment it is produced: the runner owns the session. */
export type Report = (messages: TranscriptMessage[]) => Promise<void>;

/** Follows what one model call adds to the turn, also when its context is summarized between steps. */
export function stepTracker(state: { attemptMessages: ModelMessage[]; compacted: boolean }, onReset: () => void) {
  let steps: ModelMessage[] = [];
  let seen = 0;
  return {
    add: (step: ModelMessage[]): void => {
      steps.push(...step);
      seen += step.length;
    },
    onCompacted: (messages: ModelMessage[]): void => {
      state.attemptMessages = messages;
      state.compacted = true;
      steps = [];
      onReset();
    },
    // The finished steps as sent, not as rebuilt from a cut stream, which loses the reasoning.
    commit: (generated: ModelMessage[]): void => {
      state.attemptMessages = [...state.attemptMessages, ...steps, ...generated.slice(seen)];
    },
  };
}

/** Iteration cap hit: one summary call that cannot act before returning control. */
export async function maybeWrapUp(
  model: LanguageModel,
  convo: ModelMessage[],
  systemPrompt: string,
  tools: ToolSet,
  ctx: Pick<LoopContext, "signal" | "onPhase" | "onActivity">,
  report: Report,
  onModelCall: (request: LanguageModelCallStartEvent) => void,
  reasoning?: CompactionContext["reasoning"],
): Promise<string> {
  ctx.signal.throwIfAborted();
  let text = "The turn reached its round limit.";
  try {
    const summary = (await runWrapUp({
      model, messages: convo, system: systemPrompt, tools, abortSignal: ctx.signal,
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

/** Cap on rounds for a model that never attempts delivery. */
export const MAX_CONTINUATIONS = 10;

/** Appended to the conversation when a model call retries a cut attempt: the retry carries the
 * generated context, so no work is replayed and nothing already received is re-emitted. */
export const RETRY_CONTINUE_INSTRUCTION =
  "A previous attempt of this turn was cut off by the model service. Everything already delivered and " +
  "done is in the conversation above: continue from where it stopped, and do not send a message the " +
  "person already received.";

export const RETRY_WORKER_INSTRUCTION =
  "Continue from the previous attempt's work and return your final result to the parent agent.";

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
