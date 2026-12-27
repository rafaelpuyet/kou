// One model stream attempt: retries, truncation recovery, continuation and round limits.
import type { LanguageModelCallStartEvent, ModelMessage, ToolSet } from "ai";
import type { LoopContext } from "../../gateway/index.js";
import { isTurnInactivity, isTurnInterrupted } from "../../gateway/turn-liveness.js";
import { log } from "../../logger.js";
import { FALLBACK_NOTICE_INSTRUCTION } from "../../llm/fallback.js";
import { CONTINUATION_NUDGE, EMPTY_TOOL_RESPONSE_NUDGE, runContinue, streamOnce } from "../../llm/loop.js";
import { harnessNote, toTranscriptMessage } from "../../llm/messages.js";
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
import { RETRY_CONTINUE_INSTRUCTION, RETRY_WORKER_INSTRUCTION, enforceContinuation, maybeWrapUp, stepTracker } from "./turn-continuation.js";
import type { ContinuationBudget, Report } from "./turn-continuation.js";
import { collectStream, type ProviderFor } from "./turn-stream.js";

type Reasoning = "low" | "medium" | "high" | "none" | "minimal" | "xhigh" | undefined;

const MAX_MEDIA_ROUNDS = 3;

export interface AttemptState {
  attemptMessages: ModelMessage[];
  active: { model: string; system: string; contextWindow: number };
  lastRequest: Omit<CompactionContext, "spanLength"> | undefined;
  /** The run was summarized midway: `attemptMessages` no longer starts with the chat history. */
  compacted: boolean;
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
  /** Messages the active model started from; anything after them is work of this turn. */
  let startLength = primary.messages.length;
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

  /** Instructions go at the end and stay in the history: moving one breaks the cached prefix. */
  const note = async (content: string): Promise<void> => {
    if (state.attemptMessages.at(-1)?.content === content) return;
    state.attemptMessages = [...state.attemptMessages, { role: "user", content }];
    await report([harnessNote(content)]);
  };

  const trackSteps = () => stepTracker(state, () => { startLength = 0; });

  return async (m: string, isFallback = false, isRetry = false): Promise<RunStreamResult> => {
    if (outOfRounds()) throw new Error("The turn reached its round limit.");
    if (ctx.metrics !== undefined) ctx.metrics.model = m;
    const provider = createProviderFor(m);
    log.info(`[llm] provider=${provider.provider} modelId=${provider.modelId}`);
    retryRole = isRetry ? (isFallback ? "fallback" : "primary") : undefined;
    if (retryRole !== undefined) ctx.onPhase?.("retrying", retryRole);
    if (state.active.model !== m) {
      const window = windowFor(m, chosen);
      const backup = await frozenSystem(tools, agentId, m, window, true);
      const backupPrompt = promptFor(backup.system, historyFor(window));
      // Keep the work a failed primary attempt already produced, but trim the old history
      // so the backup fits its own window.
      const extra = state.attemptMessages.slice(startLength);
      const base = state.compacted ? [] : backupPrompt.messages;
      state.attemptMessages = [...base, ...extra];
      startLength = base.length;
      state.active = { model: m, system: backupPrompt.system, contextWindow: window };
    }
    // Without completed work the retry repeats the same request, which is a full cache hit.
    if (isRetry && state.attemptMessages.length > startLength) {
      await note(subagent ? RETRY_WORKER_INSTRUCTION : RETRY_CONTINUE_INSTRUCTION);
    }
    // The backup has its own prefix, so its notice can live in the prompt: the model tells the
    // user, in their language, that a backup answered.
    const notice = isFallback && !subagent ? FALLBACK_NOTICE_INSTRUCTION : undefined;
    const runSystem = [state.active.system, systemSuffix, notice].filter(Boolean).join("\n\n");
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
      const text = await maybeWrapUp(provider.model, state.attemptMessages, runSystem, tools, phaseCtx, report, (request) => {
        countStep();
        captureRequest(request);
      }, streamReasoning);
      return { text, used, messages: transcriptOut, outputTokens, limit: true };
    };

    const streamAttempt = async (
      maxOutputTokens?: number,
    ): Promise<{ collected: Awaited<ReturnType<typeof collectStream>>; finishReason: string }> => {
      let saved = 0;
      const track = trackSteps();
      // Every completed step reaches the transcript as it happens: a crash then loses only
      // the step in flight, and the resumed turn continues from the checkpoint.
      const saveSteps = subagent || ctx.voice?.connected || ctx.call !== true;
      const result = await streamOnce({
        model: provider.model,
        onStepMessages: async (step) => {
          track.add(step);
          if (!saveSteps) return;
          await report(step.map((msg) => toTranscriptMessage(msg as GeneratedMessage)));
          saved += step.length;
        },
        messages: state.attemptMessages,
        tools,
        stopWhen,
        system: runSystem, abortSignal: ctx.signal,
        onPhase, onModelCall: startModelRound,
        contextWindow: state.active.contextWindow, onActivity: ctx.onActivity, onCompacted: track.onCompacted,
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
      track.commit(collected.generated);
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

    /** Text-only follow-up: the exchange joins the history exactly as it was sent. */
    const continueWith = async (nudge: string) => {
      const cont = await runContinue({
        model: provider.model,
        messages: state.attemptMessages,
        system: runSystem,
        tools,
        abortSignal: ctx.signal,
        onPhase,
        onActivity: ctx.onActivity,
        onModelCall: startModelRound,
        nudge,
        ...(streamReasoning !== undefined ? { reasoning: streamReasoning } : {}),
      });
      state.turnOutputTokens += cont.outputTokens;
      const generated: ModelMessage[] = [];
      if (cont.text.trim() !== "") {
        const answer = { role: "assistant" as const, content: [{ type: "text" as const, text: cont.text }] };
        generated.push(answer);
        await note(nudge);
        state.attemptMessages = [...state.attemptMessages, answer];
        await report([toTranscriptMessage(answer)]);
      }
      return { ...cont, generated };
    };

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
          const cont = await continueWith(CONTINUE_AFTER_TRUNCATION);
          return {
            text: cont.text,
            used: [],
            generated: cont.generated,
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
        text = (await continueWith(EMPTY_TOOL_RESPONSE_NUDGE)).text.trim() || text;
      } catch (err) {
        if (!outOfRounds()) throw err;
      }
    }
    if (!subagent && !turnClosed(runRef) && !runRef.attempted) {
      text = await enforceContinuation(text, runRef, continuations, outOfRounds, async () => {
        await note(CONTINUATION_NUDGE);
        let savedSteps = 0;
        const track = trackSteps();
        const collected = await collect(streamOnce({
          model: provider.model, messages: state.attemptMessages, tools, stopWhen, system: runSystem, abortSignal: ctx.signal,
          onPhase, onModelCall: startModelRound,
          contextWindow: state.active.contextWindow, onActivity: ctx.onActivity, onCompacted: track.onCompacted,
          onStepMessages: async (step) => {
            track.add(step);
            if (ctx.call === true) return;
            await report(step.map((msg) => toTranscriptMessage(msg as GeneratedMessage)));
            savedSteps += step.length;
          },
          ...checkpointHooks,
          ...(streamReasoning !== undefined ? { reasoning: streamReasoning } : {}),
        }));
        ctx.signal.throwIfAborted();
        state.turnOutputTokens += collected.totalOutputTokens;
        track.commit(collected.generated);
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
