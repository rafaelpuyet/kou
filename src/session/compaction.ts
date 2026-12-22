import { log } from "../logger.js";
import {
  COMPACTION_THRESHOLD,
  DEFAULT_CONTEXT_WINDOW,
  healthyWindow,
  shouldCompactTokens,
} from "./context-window.js";
import { getOrCreateMeta, loadSummaryBody, loadTranscriptFrom, saveSummary } from "./store.js";
import type { TranscriptMessage } from "./store.js";
import { buildStructuredSummary, type Summarizer } from "./summary.js";
import {
  estimateMessagesTokens,
  estimateTokens,
  estimateToolsTokens,
  type EstimableMessage,
} from "./token-estimate.js";

export { DEFAULT_CONTEXT_WINDOW, resolveContextWindow } from "./context-window.js";
export { estimateMessagesTokens, estimateTokens, estimateToolsTokens } from "./token-estimate.js";
export type { EstimableMessage } from "./token-estimate.js";
export {
  SUMMARY_SECTIONS,
  buildCompactionInstruction,
  buildStructuredSummary,
  createCompactionSummarizer,
  isTruncatedSummary,
} from "./summary.js";
export type {
  CompactionContext,
  Summarizer,
  SummarizerContext,
  SummaryModelContext,
} from "./summary.js";

interface CompactOk {
  ok: true;
  from: number;
  to: number;
}

interface CompactSkipped {
  ok: false;
  reason: "no-pending" | "summary-failed";
  cursor: number;
  detail?: string;
}

type CompactResult = CompactOk | CompactSkipped;

interface CompactSaveDeps {
  dataDir: string;
  agentId: string;
  onCompacted?: (span: TranscriptMessage[]) => void;
  signal?: AbortSignal;
}

/** The previous memory leads the merged body so the local template never drops what it knew. */
function mergePreviousSummary(previousSummary: string, body: string): string {
  const prev = previousSummary.trim();
  return prev === "" ? body : `${prev}\n\n${body}`;
}

/** Hard cap on the saved body: an ever-growing summary would occupy what compaction is meant to
 * free. Cutting by the end is safe — a half summary is still useful memory. */
export const MAX_SUMMARY_CHARS = 40_000;

function capSummary(summary: string): string {
  return summary.length > MAX_SUMMARY_CHARS ? summary.slice(0, MAX_SUMMARY_CHARS) : summary;
}

/** Runs the summarizer over `span` and, on success, persists and notifies. The previous summary
 * is always handed in; a failed summarizer leaves the span pending. */
async function summarizeAndSave(
  deps: CompactSaveDeps,
  from: number,
  span: TranscriptMessage[],
  summarize: Summarizer | undefined,
): Promise<CompactResult> {
  const previousSummary = await loadSummaryBody(deps.dataDir, deps.agentId);
  let summary: string;
  let kind: "model" | "fallback";
  if (summarize === undefined) {
    kind = "fallback";
    summary = mergePreviousSummary(previousSummary, buildStructuredSummary(span));
  } else {
    try {
      summary = await summarize(span, previousSummary);
      if (summary.trim() === "") throw new Error("empty summary");
      kind = "model";
    } catch (e: unknown) {
      const detail = e instanceof Error ? e.message : String(e);
      return { ok: false, reason: "summary-failed", cursor: from, detail };
    }
  }

  const capped = capSummary(summary);
  const to = from + span.length;
  const body = capped.endsWith("\n") ? capped : `${capped}\n`;
  await saveSummary(deps.dataDir, deps.agentId, body, to, { signal: deps.signal });

  log.info(`[compact] summarized with ${kind} · covered ${from}→${to} · summary ${body.length} chars`);
  notifyCompacted(deps.onCompacted, span);
  return { ok: true, from, to };
}

/** Best-effort hook: a failure in the consumer must never fail compaction. */
function notifyCompacted(cb: ((span: TranscriptMessage[]) => void) | undefined, span: TranscriptMessage[]): void {
  if (cb === undefined) return;
  try {
    cb(span);
  } catch {
  }
}

interface MiddleDeps {
  dataDir: string;
  agentId: string;
  /** Context window used to size the token tail. */
  windowSize?: number;
  /** Tokens the request spends before the tail: system, summary and tool schemas. */
  reservedTokens?: number;
  summarize?: Summarizer;
  /** Called with the compacted middle span (best-effort). */
  onCompacted?: (span: TranscriptMessage[]) => void;
  signal?: AbortSignal;
}

const MIN_TAIL_SIZE = 1;

/** Lean tail mode: 2.5% of the window clamped to 10k-25k tokens; never more than 20% of
 * the window (a tiny window would leave nothing to compact) and at least ~2 short turns. */
export function tokenTailBudget(windowSize?: number, reservedTokens = 0): number {
  const w = Number.isFinite(windowSize) && (windowSize as number) > 0 ? (windowSize as number) : DEFAULT_CONTEXT_WINDOW;
  const base = Math.min(25_000, Math.max(10_000, Math.floor(w * 0.025)));
  // The system prompt, summary and tools travel on every call: the tail can only
  // fill what is left, or the sum exceeds the window even after compaction ran.
  const room = Math.floor(w * 0.9) - Math.max(0, reservedTokens);
  // A floor of 20: with an absurd window or a huge system prompt, a minimal tail beats none.
  return Math.max(20, Math.min(base, Math.floor(w * 0.2), room));
}

/** Walks backward accumulating tokens until the budget and returns the tail start. The tail keeps
 * at least one trailing user message and never splits a round. */
export function tailStartByTokens(
  pending: TranscriptMessage[],
  budgetTokens: number,
): number {
  let acc = 0;
  let start = pending.length;
  // Guaranteed user message at the very end.
  let sawUser = false;
  for (let i = pending.length - 1; i >= 0; i--) {
    const m = pending[i]!;
    // Message i always stays in the tail once accumulated; exceeding the budget ends the walk.
    start = i;
    acc += estimateMessagesTokens([m]);
    if (m.role === "user") sawUser = true;
    if (acc >= budgetTokens && sawUser) break;
  }
  // Never split a tool round: the message following the cut must not be an orphan tool.
  while (start < pending.length - MIN_TAIL_SIZE && pending[start]?.role === "tool") {
    start++;
  }
  // The tail must not BEGIN with a tool row: its owning assistant call would be summarized away
  // and providers reject an unpaired tool result. Pull the owner into the tail.
  while (start > 0 && pending[start]?.role === "tool") start--;
  return start;
}

async function compactMiddle(deps: MiddleDeps): Promise<CompactResult> {
  // Hoisted so the failure path can report the real cursor instead of 0.
  let from = 0;
  try {
    const meta = await getOrCreateMeta(deps.dataDir, deps.agentId);
    from = Math.max(0, meta.cursor);
    const pending = await loadTranscriptFrom(deps.dataDir, deps.agentId, from, true);
    let cut = tailStartByTokens(pending, tokenTailBudget(deps.windowSize, deps.reservedTokens ?? 0));
    if (pending.length <= MIN_TAIL_SIZE || cut >= pending.length) {
      return { ok: false, reason: "no-pending", cursor: from };
    }
    while (cut < pending.length - MIN_TAIL_SIZE && pending[cut]?.role === "tool") {
      cut++;
    }
    const middle: TranscriptMessage[] = pending.slice(0, cut).map((m) => ({ ...m }));
    if (middle.length === 0) {
      return { ok: false, reason: "no-pending", cursor: from };
    }
    // A model failure leaves the span pending for the next attempt.
    return await summarizeAndSave(deps, from, middle, deps.summarize);
  } catch (e: unknown) {
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: "summary-failed", cursor: from, detail };
  }
}

interface PreflightDeps {
  dataDir: string;
  agentId: string;
  system: string;
  messages?: Array<EstimableMessage>;
  /** Tool set sent with the request; its schema cost is added to the estimate. */
  tools?: unknown;
  windowSize?: number;
  ratio?: number;
  summarize?: Summarizer;
  /** Called with the compacted span (best-effort). */
  onCompacted?: (span: TranscriptMessage[]) => void;
  signal?: AbortSignal;
}

interface PreflightResult {
  compacted: boolean;
  tokensUsed: number;
  windowSize: number;
  /** Cursor AFTER this check: compaction advances it, so the turn that triggered it must use
   * THIS value, or it still sends the span it just summarized and can overshoot. */
  cursor?: number;
}

export async function preflightCompaction(deps: PreflightDeps): Promise<PreflightResult> {
  const windowSize = healthyWindow(deps.windowSize);
  const messagesList = deps.messages ?? [];
  try {
    const ratio = Number.isFinite(deps.ratio) ? (deps.ratio as number) : COMPACTION_THRESHOLD;
    // The estimators never throw, so there is a single decision path: usage vs. the window.
    const usage = estimateTokens(deps.system) + estimateMessagesTokens(messagesList) + estimateToolsTokens(deps.tools);
    if (!shouldCompactTokens(usage, windowSize, ratio)) {
      return { compacted: false, tokensUsed: usage, windowSize };
    }
    deps.signal?.throwIfAborted();
    const r = await compactMiddle({
      dataDir: deps.dataDir,
      agentId: deps.agentId,
      windowSize,
      reservedTokens: estimateTokens(deps.system) + estimateToolsTokens(deps.tools),
      summarize: deps.summarize,
      onCompacted: deps.onCompacted,
      signal: deps.signal,
    });
    if (!r.ok && r.reason === "summary-failed" && !deps.signal?.aborted) {
      log.warn(`[compact] summary failed for ${deps.agentId}: ${r.detail}`);
    }
    return { compacted: r.ok, tokensUsed: usage, windowSize, ...(r.ok ? { cursor: r.to } : {}) };
  } catch (e: unknown) {
    // The turn continues uncompacted (never fails here), but the reason must leave a trace.
    const detail = e instanceof Error ? e.message : String(e);
    if (!deps.signal?.aborted) log.error(`[compact] check failed, continuing without compaction: ${detail}`);
    return { compacted: false, tokensUsed: 0, windowSize };
  }
}
