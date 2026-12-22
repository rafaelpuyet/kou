// One model stream attempt: retries, truncation recovery, continuation and round limits.
import type { LanguageModelCallStartEvent, ModelMessage, ToolSet } from "ai";
import type { LoopContext } from "../../gateway/index.js";
import { isTurnInactivity, isTurnInterrupted } from "../../gateway/turn-liveness.js";
import { log } from "../../logger.js";
import { FALLBACK_NOTICE_INSTRUCTION } from "../../llm/fallback.js";
import { CONTINUATION_NUDGE, runContinue, streamOnce } from "../../llm/loop.js";
import { toTranscriptMessage } from "../../llm/messages.js";
import type { GeneratedMessage } from "../../llm/messages.js";
import { ContentFilterError, CONTINUE_AFTER_TRUNCATION, isContentFilter, resolveTruncation } from "../../llm/truncation.js";
import type { CompactionContext } from "../../session/compaction.js";
import type { TranscriptMessage } from "../../session/index.js";
import { ToolBlockedError } from "../../tools/gate.js";
import type { SendRef } from "../../tools/send-message.js";
import {
  capabilityField,
  mediaModalitiesIn,
  replaceUnsupportedMedia,
  unsupportedModalities,
} from "../../llm/model-media.js";
import { currentRunScope, turnClosed } from "../../tools/run-scope.js";
import type { ChosenModel, TurnContext } from "./turn-context.js";
import { RETRY_CONTINUE_INSTRUCTION, enforceContinuation, maybeContinueIfEmpty, maybeWrapUp } from "./turn-continuation.js";
import type { ContinuationBudget, Report } from "./turn-continuation.js";
import { CALL_MODE, collectStream, type ProviderFor } from "./turn-stream.js";

type Reasoning = "low" | "medium" | "high" | "none" | "minimal" | "xhigh" | undefined;

const MAX_MEDIA_ROUNDS = 3;

export interface AttemptState {
  attemptMessages: ModelMessage[];
  active: { model: string; system: string; contextWindow: number };
  lastRequest: Omit<CompactionContext, "spanLength"> | undefined;
  turnOutputTokens: number;
  toolFailure: Error | undefined;
}

export interface RunStreamResult {
  text: string;
  used: string[];
  messages: TranscriptMessage[];
  outputTokens: number;
  limit?: boolean;
}

interface AttemptRunnerParams {
  ctx: LoopContext;
  runRef: SendRef;
  chosen: ChosenModel;
  subagent: boolean;
  agentId: string;
  tools: ToolSet;
  systemSuffix: string | undefined;
  reasoning: Reasoning;
  fallbackReasoning: Reasoning;
  createProviderFor: ProviderFor;
  windowFor: TurnContext["windowFor"];
  frozenSystem: TurnContext["frozenSystem"];
  promptFor: (system: string, historyForWindow?: ModelMessage[]) => { system: string; messages: ModelMessage[] };
  historyFor: (window: number) => ModelMessage[];
  report: Report;
  continuations: ContinuationBudget;
  outOfRounds: () => boolean;
  startRound: () => void;
  countStep: () => void;
  maxRounds: number;
  primary: { system: string; messages: ModelMessage[] };
  state: AttemptState;
  transcriptOut: TranscriptMessage[];
}

export function createAttemptRunner(params: AttemptRunnerParams): (m: string, isFallback?: boolean, isRetry?: boolean) => Promise<RunStreamResult> {
  const { ctx, runRef, chosen, subagent, agentId, tools, systemSuffix, reasoning, fallbackReasoning, createProviderFor, windowFor, frozenSystem, promptFor, historyFor, report, continuations, outOfRounds, startRound, countStep, maxRounds, primary, state, transcriptOut } = params;

  const stopWhen = (): boolean => outOfRounds() || turnClosed(runRef) || ctx.voice?.ending === true;
  let retryRole: "primary" | "fallback" | undefined;
  const onPhase: NonNullable<LoopContext["onPhase"]> = (phase, toolName) => {
    if (phase === "thinking" && retryRole !== undefined) return;
    ctx.onPhase?.(phase, toolName);
  };
  const phaseCtx = { signal: ctx.signal, onPhase, onActivity: ctx.onActivity };
  const onProgress: LoopContext["onProgress"] = ctx.onProgress === undefined ? undefined : (event) => {
    if (!turnClosed(runRef)) ctx.onProgress?.(event);
  };
  const collect = (stream: Parameters<typeof collectStream>[0]) =>
    collectStream(stream, ctx.onTextDelta, ctx.onToolInputDelta, (name, err) => {
      if (err instanceof ToolBlockedError) return;
      state.toolFailure ??= new Error(`Tool "${name}" failed: ${err instanceof Error ? err.message : String(err)}`);
    }, () => {
      if (ctx.metrics !== undefined) ctx.metrics.toolCalls += 1;
    }, ctx.onActivity);
  const checkpointHooks = ctx.checkpoint === undefined
    ? {}
    : {
        onToolStart: (call: { toolCallId: string; toolName: string; input: unknown }) => {
          ctx.checkpoint?.toolStart(call);
        },
        onToolEnd: (output: { toolCallId: string; type: string; output?: unknown; error?: unknown }) => {
          ctx.checkpoint?.toolEnd(output);
        },
      };

  return async (m: string, isFallback = false, isRetry = false): Promise<RunStreamResult> => {
    if (outOfRounds()) throw new Error("The turn reached its round limit.");
    if (ctx.metrics !== undefined) ctx.metrics.model = m;
    const provider = createProviderFor(m);
    log.info(`[llm] provider=${provider.provider} modelId=${provider.modelId}`);
    retryRole = isRetry ? (isFallback ? "fallback" : "primary") : undefined;
    if (retryRole !== undefined) ctx.onPhase?.("retrying", retryRole);
    // The retry notes: the model tells the user, in their language, that a backup answered,
    // and continues the cut attempt.
    const notes = subagent
      ? (isRetry ? ["Continue from the previous attempt's work and return your final result to the parent agent."] : [])
      : [
        ...(isRetry ? [RETRY_CONTINUE_INSTRUCTION] : []),
        ...(isFallback ? [FALLBACK_NOTICE_INSTRUCTION] : []),
      ];
    if (state.active.model !== m) {
      const window = windowFor(m, chosen);
      const backup = await frozenSystem(tools, agentId, m, window, true);
      const backupPrompt = promptFor(backup.system, historyFor(window));
      // Keep the work a failed primary attempt already produced, but trim the old history
      // so the backup fits its own window.
      const extra = state.attemptMessages.slice(primary.messages.length);
      state.attemptMessages = [...backupPrompt.messages, ...extra];
      state.active = { model: m, system: backupPrompt.system, contextWindow: window };
    }
    const runSystem = [state.active.system, systemSuffix, ctx.call ? CALL_MODE : undefined, ...notes].filter(Boolean).join("\n\n");
    const captureRequest = (request: LanguageModelCallStartEvent): void => {
      if (ctx.afterClose === undefined || ctx.signal.aborted) return;
      state.lastRequest = {
        model: m,
        ...(chosen.fallback !== "" ? { fallback: chosen.fallback } : {}),
        system: runSystem,
        messages: request.messages,
        reasoning: request.reasoning,
        ...(request.tools?.length ? { tools } : {}),
        contextWindow: state.active.contextWindow,
      };
    };
    const startModelRound = (request: LanguageModelCallStartEvent): void => {
      startRound();
      captureRequest(request);
      ctx.checkpoint?.modelCall(request.messages);
    };
    const streamReasoning = isFallback ? fallbackReasoning : reasoning;
    const closeAtLimit = async (used: string[], outputTokens: number) => {
      log.warn(`[turn] round cap (${maxRounds}) reached; ending the turn`);
      const text = await maybeWrapUp(provider.model, state.attemptMessages, runSystem, phaseCtx, report, (request) => {
        countStep();
        captureRequest(request);
      }, streamReasoning);
      return { text, used, messages: transcriptOut, outputTokens, limit: true };
    };

    const streamAttempt = async (
      maxOutputTokens?: number,
    ): Promise<{ collected: Awaited<ReturnType<typeof collectStream>>; finishReason: string }> => {
      let saved = 0;
      // Every completed step reaches the transcript as it happens: a crash then loses only
      // the step in flight, and the resumed turn continues from the checkpoint.
      const saveSteps = subagent || ctx.voice?.connected || ctx.call !== true;
      const result = await streamOnce({
        model: provider.model,
        onStepMessages: saveSteps ? async (step) => {
          await report(step.map((msg) => toTranscriptMessage(msg as GeneratedMessage)));
          saved += step.length;
        } : undefined,
        messages: state.attemptMessages,
        tools,
        stopWhen,
        system: runSystem,
        abortSignal: ctx.signal,
        onPhase,
        onModelCall: startModelRound,
        ...checkpointHooks,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(onProgress ? { onProgress } : {}),
        ...(streamReasoning !== undefined ? { reasoning: streamReasoning } : {}),
      });
      const collected = await collect(result);
      if (subagent) ctx.signal.throwIfAborted();
      let finishReason = "stop";
      try {
        finishReason = await result.finishReason;
        if (subagent && collected.error == null) collected.text = await result.text;
      } catch {
        finishReason = "stop";
      }
      state.turnOutputTokens += collected.totalOutputTokens;
      state.attemptMessages = [...state.attemptMessages, ...collected.generated];
      if (saved < collected.messages.length) await report(collected.messages.slice(saved));
      return { collected, finishReason };
    };

    const failedAttempt = (error: unknown): Awaited<ReturnType<typeof streamAttempt>> => ({
      collected: {
        text: "",
        used: [],
        generated: [],
        messages: [],
        error,
        lastStepToolActivity: false,
        lastStepOutputTokens: undefined,
        totalOutputTokens: 0,
      },
      finishReason: "error",
    });

    /** Retries a call whose media the provider explicitly rejected, with notes instead of the files. */
    const attemptStream = async (maxOutputTokens?: number): Promise<Awaited<ReturnType<typeof streamAttempt>>> => {
      let attempt: Awaited<ReturnType<typeof streamAttempt>>;
      try {
        attempt = await streamAttempt(maxOutputTokens);
      } catch (err) {
        attempt = failedAttempt(err);
      }
      for (let round = 0; round < MAX_MEDIA_ROUNDS; round += 1) {
        const error = attempt.collected.error;
        if (error === null || error === undefined) return attempt;
        const rejected = unsupportedModalities(error, mediaModalitiesIn(state.attemptMessages));
        if (rejected === undefined || rejected.length === 0) return attempt;
        const rewritten = replaceUnsupportedMedia(state.attemptMessages, rejected);
        if (!rewritten.changed) return attempt;
        state.attemptMessages = rewritten.messages;
        const scopeCaps = currentRunScope()?.capabilities;
        for (const modality of rejected) {
          const field = capabilityField(modality);
          if (chosen.capabilities !== undefined) chosen.capabilities[field] = false;
          if (scopeCaps !== undefined) scopeCaps[field] = false;
        }
        log.info(`[llm] "${m}" rejected ${rejected.join(", ")} input; retrying with a note instead of the media`);
        try {
          attempt = await streamAttempt(maxOutputTokens);
        } catch (err) {
          attempt = failedAttempt(err);
        }
      }
      return attempt;
    };

    /** A provider failure is retryable: the accumulated context travels to the next attempt. */
    const fail = (collected: Awaited<ReturnType<typeof collectStream>>): never => {
      // A turn cut by a new message (or shutdown) is not a model failure: no stream-error log,
      // no retry, no notice. A liveness cut keeps its own reason, because the stream it cut
      // fails with a parsing error that would hide the cause.
      if (isTurnInterrupted(ctx.signal)) throw ctx.signal.reason ?? new Error("turn interrupted");
      if (isTurnInactivity(ctx.signal.reason)) throw ctx.signal.reason;
      const msg = collected.error instanceof Error ? collected.error.message : String(collected.error);
      log.error(`[llm] stream error after ${collected.used.length} tool call(s): ${msg}`);
      // The cause lets the turn tell a watchdog cut (own notice) from any other failure.
      throw new Error(
        `llm error: ${msg}`,
        collected.error instanceof Error ? { cause: collected.error } : undefined,
      );
    };

    /** The provider withheld the answer: keep the tool work and hand the turn to the fallback. */
    const filtered = (collected: Awaited<ReturnType<typeof collectStream>>): never => {
      log.warn("[llm] response withheld by the provider content filter");
      throw new ContentFilterError();
    };

    const toAttempt = (collected: Awaited<ReturnType<typeof collectStream>>, finishReason: string) => ({
      text: collected.text,
      used: collected.used,
      generated: collected.generated,
      finishReason,
      toolActivity: collected.lastStepToolActivity,
      ...(collected.lastStepOutputTokens !== undefined ? { outputTokens: collected.lastStepOutputTokens } : {}),
      totalOutputTokens: collected.totalOutputTokens,
    });

    const first = await attemptStream();
    if (turnClosed(runRef) || ctx.voice?.ending) {
      return {
        text: first.collected.text, used: first.collected.used, messages: transcriptOut,
        outputTokens: state.turnOutputTokens,
      };
    }
    if (outOfRounds() && !runRef.attempted && (first.collected.error != null || first.finishReason !== "stop")) {
      return closeAtLimit(first.collected.used, state.turnOutputTokens);
    }
    if (first.collected.error !== null && first.collected.error !== undefined) fail(first.collected);
    // The provider refused the content: never deliver it. The fallback chain takes over.
    if (isContentFilter(first.finishReason)) filtered(first.collected);

    const outcome = await resolveTruncation({
      first: toAttempt(first.collected, first.finishReason),
      shouldStop: stopWhen,
      retryToolCall: async (maxOutputTokens) => {
        const retry = await attemptStream(maxOutputTokens);
        if (!stopWhen()) {
          if (retry.collected.error != null) fail(retry.collected);
          if (isContentFilter(retry.finishReason)) filtered(retry.collected);
        }
        return toAttempt(retry.collected, turnClosed(runRef) ? "stop" : retry.finishReason);
      },
      continueText: async () => {
        try {
          const cont = await runContinue({
            model: provider.model,
            messages: state.attemptMessages,
            system: runSystem,
            ...(ctx.signal !== undefined ? { abortSignal: ctx.signal } : {}),
            onPhase,
            onActivity: ctx.onActivity,
            onModelCall: startModelRound,
            nudge: CONTINUE_AFTER_TRUNCATION,
            ...(streamReasoning !== undefined ? { reasoning: streamReasoning } : {}),
          });
          state.attemptMessages = [...state.attemptMessages, ...cont.messages];
          state.turnOutputTokens += cont.outputTokens;
          await report(cont.messages.map((msg) => toTranscriptMessage(msg as unknown as GeneratedMessage)));
          return {
            text: cont.text,
            used: [],
            generated: cont.messages,
            finishReason: cont.finishReason,
            toolActivity: false,
          };
        } catch (err) {
          if (outOfRounds()) {
            return { text: "", used: [], generated: [], finishReason: "length", toolActivity: false };
          }
          throw err;
        }
      },
    });

    let text = outcome.text;
    if (!stopWhen() && !runRef.attempted && !outcome.truncated && text.trim() === "" && outcome.used.length > 0) {
      try {
        text = await maybeContinueIfEmpty(provider.model, state.attemptMessages, runSystem, phaseCtx, text, report, startModelRound, streamReasoning);
      } catch (err) {
        if (!outOfRounds()) throw err;
      }
    }
    if (!subagent && !turnClosed(runRef) && !runRef.attempted) {
      text = await enforceContinuation(text, runRef, continuations, outOfRounds, async () => {
        const messages: ModelMessage[] = [...state.attemptMessages, { role: "user", content: CONTINUATION_NUDGE }];
        let savedSteps = 0;
        const collected = await collect(streamOnce({
          model: provider.model, messages, tools, stopWhen, system: runSystem, abortSignal: ctx.signal,
          onPhase, onModelCall: startModelRound,
          ...(ctx.call !== true ? {
            onStepMessages: async (step) => {
              await report(step.map((msg) => toTranscriptMessage(msg as GeneratedMessage)));
              savedSteps += step.length;
            },
          } : {}),
          ...checkpointHooks,
          ...(streamReasoning !== undefined ? { reasoning: streamReasoning } : {}),
        }));
        ctx.signal.throwIfAborted();
        state.turnOutputTokens += collected.totalOutputTokens;
        state.attemptMessages = [...state.attemptMessages, ...collected.generated];
        if (savedSteps < collected.messages.length) await report(collected.messages.slice(savedSteps));
        if (!stopWhen() && collected.error != null) throw collected.error;
        return collected.text;
      });
    }
    if (outOfRounds() && !turnClosed(runRef) && !runRef.attempted && (!subagent || outcome.truncated || text.trim() === "")) {
      return closeAtLimit(outcome.used, state.turnOutputTokens);
    }
    return { text, used: outcome.used, messages: transcriptOut, outputTokens: state.turnOutputTokens };
  };
}
