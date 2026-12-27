// One turn run: history, compaction preflight, stream attempts and fallback.
import type { ModelMessage } from "ai";
import { buildTurnPrompt } from "../../agent/prompt.js";
import { CALL_NOTE_NAME, callEnded } from "../../gateway/call/call-mode.js";
import type { LoopContext, LoopResult } from "../../gateway/index.js";
import { log } from "../../logger.js";
import { withFallback } from "../../llm/fallback.js";
import { resolveMaxIterations, MAX_ITERATIONS_DEFAULT } from "../../llm/loop.js";
import { formatStamp, sanitizeValue, toModelMessages, toTranscriptMessage } from "../../llm/messages.js";
import { stripUnsupportedMedia } from "../../llm/model-media.js";
import { currentProviderSessionKey } from "../../llm/provider-fetch.js";
import type { GeneratedMessage } from "../../llm/messages.js";
import { resumeMessages } from "../../llm/resume.js";
import { ContentFilterError } from "../../llm/truncation.js";
import { estimateMessagesTokens, tailStartByTokens, tokenTailBudget } from "../../session/compaction.js";
import type { SummaryModelContext } from "../../session/compaction.js";
import { defaultSessionId, getOrCreateMeta, loadSummaryBody, loadTranscriptFrom, saveSentUserMessage, touchSession } from "../../session/index.js";
import type { TranscriptMessage } from "../../session/index.js";
import { lastContactAt, openingWhen } from "../../temporal.js";
import { stripSilentMessages } from "../../tools/send-message.js";
import type { SendRef } from "../../tools/send-message.js";
import { turnClosed, withProviderSessionKey } from "../../tools/run-scope.js";
import { userMediaParts } from "../../tools/media.js";
import type { AttemptState } from "./turn-attempt.js";
import { createAttemptRunner } from "./turn-attempt.js";
import { resolveMaxContinuations } from "./turn-continuation.js";
import type { Report } from "./turn-continuation.js";
import type { ChosenModel, TurnContext, TurnDeps } from "./turn-context.js";

export function createRunTurn(deps: TurnDeps, context: TurnContext) {
  const { dataDir, createProviderFor, systemSuffix, summarize, subagent = false } = deps;
  const { checkCompaction, frozenSystem, windowFor } = context;

  return async (text: string, ctx: LoopContext, runRef: SendRef, chosen: ChosenModel): Promise<LoopResult> => {
    ctx.signal.throwIfAborted();
    // Delivery already happened before the interruption: nothing left to generate.
    const cutCall = ctx.resume?.call === true;
    if (!cutCall && ctx.resume?.delivery !== undefined && (ctx.resume.delivery.used || ctx.resume.delivery.silent)) {
      return { text: "[SILENT]", messages: [] };
    }
    const model = chosen.model;
    if (ctx.metrics !== undefined) ctx.metrics.model = model;
    const modelError = chosen.modelError;
    if (modelError !== undefined) throw new Error(modelError);
    // "provider-default" = omit the option (let the provider decide).
    const reasoning = chosen.reasoning === "provider-default" ? undefined : (chosen.reasoning as "low" | "medium" | "high" | "none" | "minimal" | "xhigh");
    const fallbackReasoning = chosen.fallbackReasoning === "provider-default"
      ? undefined
      : (chosen.fallbackReasoning as "low" | "medium" | "high" | "none" | "minimal" | "xhigh");
    // Every chat turn works in its resolved session; "" falls back to the profile's default.
    const ctxSession = typeof ctx.sessionId === "string" && ctx.sessionId.trim() !== "" ? ctx.sessionId.trim() : undefined;
    const agentId = ctxSession ?? defaultSessionId(dataDir);
    touchSession(dataDir, agentId);
    // `send_message` resolves its target from this run's scope: nothing global is written here.
    const contextWindow = windowFor(model, chosen);
    const modelContext: SummaryModelContext = { model, ...(chosen.fallback !== "" ? { fallback: chosen.fallback } : {}) };
    const tools = deps.tools;
    let { system } = await frozenSystem(tools, agentId, model, contextWindow);
    // The summary is loaded before the check so the estimate covers the prompt the request carries.
    let summary = await loadSummaryBody(dataDir, agentId);
    const resumed = ctx.resume?.messages !== undefined;
    let fromTurn: number;
    if (resumed) {
      fromTurn = (await getOrCreateMeta(dataDir, agentId)).cursor;
    } else {
      const pre = await checkCompaction(tools, {
        agentId,
        system,
        contextWindow,
        // The runner already stored this turn's user message: adding it again would count it twice.
        newText: ctx.userMessageStored === true ? "" : text,
        summary,
        signal: ctx.signal,
      }, undefined, modelContext);
      if (pre.compacted) {
        // Compacting renews the session: reload identity, memories and skills in the same turn.
        const refreshed = await frozenSystem(tools, agentId, model, contextWindow);
        system = refreshed.system;
        // The summary was just rewritten: the call that triggered compaction must
        // carry the new one, not the one loaded before compacting.
        summary = await loadSummaryBody(dataDir, agentId);
        log.info(`[preflight] middle compacted by tokens (usage ~${pre.tokensUsed} of ${pre.contextWindow})`);
      }
      fromTurn = Math.max(0, pre.cursor);
    }
    let pending = await loadTranscriptFrom(dataDir, agentId, fromTurn);
    let storedUser: string | undefined;
    // The user's message is the last pending entry; drop it so the prompt does not carry it twice.
    if (ctx.userMessageStored === true && pending.length > 0) {
      const last = pending[pending.length - 1];
      if (last !== undefined && last.role === "user" && last.content === (ctx.storedUserText ?? text)) {
        pending = pending.slice(0, -1);
        storedUser = last.content;
      }
    }
    // Compaction owns the bound: the prompt is not capped by a fixed entry count (the old
    // HISTORY_TAIL=40 silently dropped messages under the token threshold).
    const pendingTokens = estimateMessagesTokens(pending);
    let visible = pending;
    if (pendingTokens > contextWindow) {
      const start = tailStartByTokens(pending, tokenTailBudget(contextWindow));
      visible = pending.slice(start);
      log.warn(
        `[history] pending ${pendingTokens} tokens > window ${contextWindow}: sending the last ${visible.length} of ${pending.length} entries`,
      );
    }
    const messageFormat = {
      stamp: ctx.call !== true,
      clean: ctx.call === true,
    };
    const history = stripUnsupportedMedia(toModelMessages(visible, messageFormat), chosen.capabilities);
    // Temporal awareness: every chat message carries its local time; a call is spoken and must not
    // inherit stamps the model can read out loud.
    const now = new Date();
    const userWhen =
      ctx.call === true
        ? undefined
        : history.length === 0
          ? openingWhen(await lastContactAt(dataDir, agentId), now)
          : formatStamp(now.toISOString());
    const userMedia = ctx.call === true
      ? []
      : await userMediaParts(dataDir, text, chosen.capabilities, deps.readableRoots);
    const promptFor = (system: string, historyForWindow: ModelMessage[] = history) =>
      buildTurnPrompt({
        system,
        summary,
        history: historyForWindow,
        userText: text,
        userWhen,
        ...(userMedia.length > 0 ? { userMedia } : {}),
      });
    const historyFor = (window: number): ModelMessage[] => {
      if (window === contextWindow) return history;
      const start = tailStartByTokens(pending, tokenTailBudget(window));
      return stripUnsupportedMedia(toModelMessages(pending.slice(start), messageFormat), chosen.capabilities);
    };
    const transcriptOut: TranscriptMessage[] = [];
    const report: Report = async (batch) => {
      const clean = subagent ? batch : stripSilentMessages(batch);
      transcriptOut.push(...clean);
      await ctx.onMessages?.(clean);
    };
    let primary = promptFor(system);
    if (resumed && ctx.resume?.messages !== undefined) {
      // Continue from the last request the previous process sent; unanswered tool calls are
      // closed as uncertain so the model verifies instead of repeating them blindly.
      const base = stripUnsupportedMedia(ctx.resume.messages, chosen.capabilities);
      const rebuilt = resumeMessages(base, ctx.resume.calls ?? []);
      const appended = rebuilt
        .slice(base.length)
        .map((message) => toTranscriptMessage(message as unknown as GeneratedMessage));
      if (appended.length > 0) await report(appended);
      primary = { system: primary.system, messages: rebuilt };
    } else if (storedUser !== undefined && ctx.call !== true) {
      await saveSentUserMessage(dataDir, agentId, storedUser, JSON.stringify(sanitizeValue(primary.messages.at(-1))));
    }
    if (cutCall) {
      const ended = callEnded("crash");
      await report([{ role: "user", name: CALL_NOTE_NAME, content: ended }]);
      primary = { system: primary.system, messages: [...primary.messages, { role: "user", content: ended }] };
    }
    const state: AttemptState = {
      attemptMessages: primary.messages,
      active: { model, system: primary.system, contextWindow },
      lastRequest: undefined,
      compacted: false,
      turnOutputTokens: 0,
      toolFailure: undefined,
    };

    const backgroundSessionKey = currentProviderSessionKey();
    ctx.afterClose?.((signal) => withProviderSessionKey(backgroundSessionKey, async () => {
      if (signal.aborted || state.lastRequest === undefined) return;
      await checkCompaction(tools, { agentId, system, summary, contextWindow, signal }, summarize === undefined
        ? undefined
        : (span, previous) => {
            const replay = state.compacted || (visible === pending && span.length <= visible.length) ? state.lastRequest : undefined;
            const context = replay === undefined ? undefined : {
              ...replay,
              // A run summarized midway already condensed the span: its last request covers all of it.
              spanLength: state.compacted ? replay.messages.length : toModelMessages(span, messageFormat).length,
            };
            return summarize(span, previous, signal, context ?? modelContext);
          });
    }));

    // Shared by the primary and the fallback, so the retry chain cannot multiply the cap.
    const continuations = { used: 0, max: resolveMaxContinuations() };
    const maxRounds = Math.min(resolveMaxIterations(), MAX_ITERATIONS_DEFAULT);
    let rounds = 0;
    const outOfRounds = (): boolean => rounds >= maxRounds;
    const countStep = (): void => {
      if (ctx.metrics !== undefined) ctx.metrics.steps += 1;
    };
    const startRound = (): void => {
      rounds += 1;
      countStep();
    };
    const runStream = createAttemptRunner({
      ctx,
      runRef,
      chosen,
      subagent,
      agentId,
      tools,
      systemSuffix,
      reasoning,
      fallbackReasoning,
      createProviderFor,
      windowFor,
      frozenSystem,
      promptFor,
      historyFor,
      report,
      continuations,
      outOfRounds,
      startRound,
      countStep,
      maxRounds,
      primary,
      state,
      transcriptOut,
    });

    const fb = chosen.fallback;
    const runResult = await withFallback({
      observe: chosen.observe,
      session: agentId,
      primary: model,
      ...(fb !== "" ? { fallback: fb } : {}),
      signal: ctx.signal,
      shouldRetrySameModel: (err) => !outOfRounds() && !(err instanceof ContentFilterError),
      onRetry: (retry) => {
        ctx.onActivity?.();
        ctx.onPhase?.("retrying", retry.isFallback ? "fallback" : "primary");
      },
      run: (m, attempt) => runStream(m, attempt.isFallback, attempt.attempt > 1 || attempt.isFallback),
    });
    const toolFailure = state.toolFailure;
    if (toolFailure !== undefined && !runRef.used && !runResult.result.limit) throw toolFailure;
    if (runResult.usedFallback) log.info(`[llm] fallback: responded "${runResult.model}"`);
    // Cost visibility: continuation rounds are the extra full-context generations.
    if (continuations.used > 0) {
      log.info(`[turn] ${continuations.used} continuation round(s) on "${runResult.model}"`);
    }
    const finalText = !subagent && runResult.result.text.trim() === "" ? "(no text from model)" : runResult.result.text;
    if (runResult.result.used.length === 0) log.info("[tools] none");
    else log.info(`[tools] used: ${runResult.result.used.join(", ")}`);
    const end = runResult.result.limit || (!runRef.attempted && continuations.used >= continuations.max)
      ? "limit"
      : runRef.attempted && !turnClosed(runRef) ? "failed" : undefined;
    return {
      text: finalText, messages: runResult.result.messages, outputTokens: runResult.result.outputTokens,
      ...(end !== undefined ? { end } : {}),
    };
  };
}
