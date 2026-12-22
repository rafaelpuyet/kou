// Shared turn context: model choice, windows, frozen system prompt and compaction checks.
import type { ToolSet } from "ai";
import type { KouConfig } from "../../config/index.js";
import { turnPreflight } from "../../agent/preflight.js";
import { getFrozenSystem, invalidateFrozenSystem } from "../../agent/system.js";
import type { ResolvedModel } from "../../llm/model-profiles.js";
import type { ModelCapabilities } from "../../llm/provider.js";
import { resolveContextWindow } from "../../session/compaction.js";
import type { Summarizer, SummarizerContext, SummaryModelContext } from "../../session/compaction.js";
import { loadSummaryBody } from "../../session/index.js";
import type { TranscriptMessage } from "../../session/index.js";
import type { ComputerController } from "../../tools/computer/index.js";
import { withProviderSessionKey } from "../../tools/run-scope.js";
import type { ProviderFor } from "./turn-stream.js";

export interface TurnDeps {
  config: KouConfig;
  dataDir: string;
  skillsDirs: string[];
  memoryLimits: { user: number; memory: number };
  systemChannel: string;
  tools: ToolSet;
  createProviderFor: ProviderFor;
  /** Resolves the model pair for one run: a named profile (session/subagent) or the default. */
  resolveModel: (
    ctx: { sessionId?: string; profile?: string },
  ) => ResolvedModel & { capabilities?: ModelCapabilities };
  summarize?: (span: TranscriptMessage[], previous: string, signal?: AbortSignal, context?: SummarizerContext) => Promise<string>;
  enqueueJournal: (span: TranscriptMessage[], date?: string) => Promise<string | void>;
  /** Live value or getter: the threshold can change from the app between turns. */
  compactionThreshold?: number | (() => number);
  /** Called after an automatic compaction (journal + review trigger). */
  onCompacted?: (span: TranscriptMessage[], sessionId: string) => void;
  /** Skip project context (AGENTS.md) — for subagents. */
  skipProject?: boolean;
  /** Readable roots for user attachments; omitted means any path the read tool can reach. */
  readableRoots?: readonly string[];
  /** Keeps the on-screen indicator on while a turn that used the computer is still running. */
  computer?: ComputerController;
  /** Appended to the frozen system prompt (e.g. subagent instructions). */
  systemSuffix?: string;
  /** A subagent's final text closes its turn. */
  subagent?: boolean;
}

export type ChosenModel = ResolvedModel & { capabilities?: ModelCapabilities };

export function createTurnContext(deps: TurnDeps) {
  const { config, dataDir, skillsDirs, memoryLimits, systemChannel, summarize, enqueueJournal, onCompacted, compactionThreshold, skipProject } = deps;

  const thresholdFor = (): number =>
    typeof compactionThreshold === "function"
      ? compactionThreshold()
      : (compactionThreshold ?? config.compactionThreshold);
  const resolveFor = (sessionId: string | undefined, profile?: string): ChosenModel => {
    return deps.resolveModel({
      ...(sessionId !== undefined && sessionId !== "" ? { sessionId } : {}),
      ...(profile !== undefined && profile !== "" ? { profile } : {}),
    });
  };
  const windowFor = (model: string, chosen: ResolvedModel): number => {
    const isFallback = chosen.fallback !== "" && model === chosen.fallback && model !== chosen.model;
    if (isFallback && chosen.fallbackContextWindowOverride !== null) return chosen.fallbackContextWindowOverride;
    if (!isFallback && chosen.contextWindowOverride !== null) return chosen.contextWindowOverride;
    return resolveContextWindow({ model, contextWindow: config.contextWindow, cwd: process.cwd() });
  };
  const frozenSystem = (tools: ToolSet, agentId: string, model: string, contextWindow: number, noCache = false) => getFrozenSystem({
    noCache,
    dataDir,
    agentId,
    skillsDir: skillsDirs,
    cwd: process.cwd(),
    session: agentId,
    model,
    channel: systemChannel,
    contextWindow,
    ...(config.memoryDir.trim() !== "" ? { memoryDir: config.memoryDir } : {}),
    memoryLimits,
    tools: Object.keys(tools),
    ...(skipProject === true ? { skipProject: true } : {}),
  });
  const checkCompaction = (
    tools: ToolSet,
    opts: Pick<Parameters<typeof turnPreflight>[0], "agentId" | "system" | "summary" | "contextWindow" | "newText" | "signal">,
    summarizeWindow?: Summarizer,
    modelContext?: SummaryModelContext,
  ) =>
    turnPreflight({
      dataDir,
      ...opts,
      tools,
      ratio: thresholdFor(),
      summarize: summarizeWindow ?? (summarize === undefined ? undefined : (span, previous) => summarize(span, previous, opts.signal, modelContext)),
      onCompacted: (span) => {
        invalidateFrozenSystem(dataDir, opts.agentId);
        if (onCompacted !== undefined) onCompacted(span, opts.agentId);
        else void enqueueJournal(span);
      },
    });

  const compactAfterNotice = async (agentId: string, signal: AbortSignal): Promise<void> => {
    const chosen = resolveFor(agentId);
    if (signal.aborted || chosen.modelError !== undefined) return;
    const model = chosen.model;
    const contextWindow = windowFor(model, chosen);
    const tools = deps.tools;
    const { system } = await frozenSystem(tools, agentId, model, contextWindow);
    const summary = await loadSummaryBody(dataDir, agentId);
    const modelContext: SummaryModelContext = { model, ...(chosen.fallback !== "" ? { fallback: chosen.fallback } : {}) };
    await withProviderSessionKey(`chat:${agentId}`, () =>
      checkCompaction(tools, { agentId, system, summary, contextWindow, signal }, undefined, modelContext),
    );
  };

  return { thresholdFor, resolveFor, windowFor, frozenSystem, checkCompaction, compactAfterNotice };
}

export type TurnContext = ReturnType<typeof createTurnContext>;
