import { reviewTranscript } from "../review/transcript.js";
import { randomUUID } from "node:crypto";
import { stepCountIs } from "ai";
import type { Tool } from "ai";
import { createCodemodeTool } from "../tools/codemode/index.js";
import { defaultSessionId } from "../session/index.js";
import { withNonInteractiveScope, withProviderSessionKey, withUsageOrigin } from "../tools/run-scope.js";
import { runOnce } from "../llm/loop.js";
import { withFallback } from "../llm/fallback.js";
import { windowOf } from "../llm/model-profiles.js";
import { createSubagentForkFn } from "../subagents/fork-chain.js";
import { createDelegateTaskTool } from "../tools/registry.js";
import type { DelegateTaskDeps, DelegateTaskForkFn } from "../subagents/delegate-task.js";
import {
  GOAL_REVIEW_MAX_STEPS,
  REVIEWER_CODEMODE_CORE_TOOL_NAMES,
  buildReviewerSystem,
  filterReviewerTools,
  runGoalReview,
} from "../subagents/goal.js";
import type { GoalReviewFn } from "../subagents/goal.js";
import type { SubagentOutcome } from "../subagents/pool.js";
import { channelPreApprover } from "../gateway/channel.js";
import type { Channel, PushChannel } from "../gateway/index.js";
import type { AppBase } from "./app-bootstrap.js";
import type { ModelsSubsystem } from "./models/app-models.js";
import type { Tools } from "./app-tools.js";

interface SubagentWiringDeps {
  base: AppBase;
  models: ModelsSubsystem;
  tools: Tools;
  getApprovalChannels: () => Channel[];
  getPushChannel: () => PushChannel | undefined;
}

export function createSubagentWiring(deps: SubagentWiringDeps) {
  const { base, models, tools, getApprovalChannels, getPushChannel } = deps;
  const { dataDir, policy } = base;
  const { registry, mcpCatalog } = tools;
  // Each subagent turn resolves the current catalog and applies the child restrictions.
  const forkFn: DelegateTaskForkFn = createSubagentForkFn({
    primary: () => models.resolveModel().model,
    resolveModel: (profile?: string) => {
      const resolved = models.modelForProfile(profile);
      return resolved;
    },
    createProviderFor: models.createProviderFor,
  });
  // Background subagents: detached from the turn that delegates them. The pool
  // owns the concurrency cap and the time limit; the delivery turns a finished
  // subagent into a durable message in the chat session that delegated it.
  //
  // The callback goes through a holder instead of naming the delivery directly:
  // the delivery needs the gateway and the channels, which only exist further
  // down, and reading a `const` declared later from a callback is a TDZ trap —
  // a result that somehow arrived during composition would blow up with a
  // ReferenceError instead of saying what is missing.
  const subagentDeliverRef: {
    fn?: (outcome: SubagentOutcome, at: string | undefined, sessionId: string) => Promise<void>;
  } = {};
  // Holder for the subagent turn runner (created after handleTurn exists).
  const subagentHandleTurnRef: {
    fn?: (
      text: string,
      ctx: any,
    ) => Promise<{ text: string; messages?: any[]; outputTokens?: number }>;
  } = {};
  // Goal reviewer: a fresh session with its own prompt and inspection tools, using the
  // profile model through the same retry and fallback chain as every other model call.
  // Its codemode scope exposes only read-only external tools and inspection core tools.
  const reviewerCodemode = createCodemodeTool(
    { dataDir, policy, nonInteractive: true },
    {
      catalog: () => mcpCatalog().filter((entry) => entry.readOnly),
      coreTools: () => {
        const all = registry.toToolSet();
        const out: Record<string, Tool> = {};
        for (const name of REVIEWER_CODEMODE_CORE_TOOL_NAMES) {
          const target = all[name];
          if (target !== undefined) out[name] = target;
        }
        return out;
      },
    },
  );
  const goalReview: GoalReviewFn = (input) => {
    const chosen = models.modelForProfile(input.profile);
    const workerSessionId = input.workerSessionId?.trim();
    const providerSessionKey = workerSessionId !== undefined && workerSessionId !== ""
      ? `goal-review:${workerSessionId}`
      : undefined;
    return withNonInteractiveScope(
      () => {
        if (chosen.modelError !== undefined) return Promise.reject(new Error(chosen.modelError));
        return withProviderSessionKey(providerSessionKey, () =>
          runGoalReview(input, {
            system: buildReviewerSystem(),
            tools: () => filterReviewerTools(registry.toToolSet(), reviewerCodemode),
            callModel: (opts) =>
              withUsageOrigin("system", () =>
                withFallback({
                  observe: chosen.observe,
                  primary: chosen.model,
                  ...(chosen.fallback !== "" ? { fallback: chosen.fallback } : {}),
                  ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
                  run: (m) =>
                    runOnce({
                      model: models.createProviderFor(m).model,
                      contextWindow: windowOf(chosen, m),
                      onStepMessages: reviewTranscript(dataDir, input.workerSessionId, m, "goal"),
                      system: opts.system,
                      messages: opts.messages,
                      tools: opts.tools,
                      stopWhen: stepCountIs(GOAL_REVIEW_MAX_STEPS),
                      ...(opts.signal !== undefined ? { abortSignal: opts.signal } : {}),
                    }),
                }),
              ).then((r) => r.result),
          }),
        );
      },
      `goal-review-${randomUUID()}`,
      input.profile ?? "",
      chosen.capabilities,
    );
  };

  const delegateDeps: Omit<DelegateTaskDeps, "dataDir"> = {
    profileNames: models.profileNames,
    resolveProfileId: models.resolveProfileId,
    capabilitiesFor: (profile) => models.modelForProfile(profile).capabilities,
    profileAgentId: defaultSessionId(dataDir),
    approverFor: (sessionId, signal) => channelPreApprover(getApprovalChannels(), sessionId, signal),
    onResult: (outcome, at, sessionId) => subagentDeliverRef.fn!(outcome, at, sessionId),
    handleTurn: (text, ctx) => subagentHandleTurnRef.fn!(text, ctx),
    review: goalReview,
    onActiveChange: (items) => {
      getPushChannel()?.subagentsChanged(items);
    },
  };
  registry.register(
    "delegate_task",
    createDelegateTaskTool(
      { dataDir, policy },
      delegateDeps,
    ),
  );
  return { forkFn, delegateDeps, subagentDeliverRef, subagentHandleTurnRef };
}

export type SubagentWiring = ReturnType<typeof createSubagentWiring>;
