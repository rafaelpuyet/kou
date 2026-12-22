import { setImmediate } from "node:timers/promises";
import { getOrCreateMeta, loadTranscriptFrom } from "../session/index.js";
import { DEFAULT_CONTEXT_WINDOW, preflightCompaction } from "../session/compaction.js";
import type { EstimableMessage, Summarizer } from "../session/compaction.js";
import type { TranscriptMessage } from "../session/store.js";
import { log } from "../logger.js";

export type CompactionJob = (signal: AbortSignal) => Promise<void>;

export class BackgroundCompactions {
  private readonly jobs = new Map<string, { done: Promise<void>; controller?: AbortController }>();

  pending(agentId: string): Promise<void> | undefined {
    return this.jobs.get(agentId)?.done;
  }

  start(agentId: string, compact: CompactionJob): void {
    if (this.jobs.has(agentId)) return;
    const controller = new AbortController();
    void this.run(agentId, () => setImmediate().then(() => compact(controller.signal)), controller)
      .catch((err: unknown) => log.warn(`[compact] background check failed for ${agentId}`, err));
  }

  run<T>(agentId: string, compact: () => Promise<T>, controller?: AbortController): Promise<T> {
    const result = Promise.resolve().then(compact);
    const done = result.then(() => undefined, () => undefined).finally(() => this.jobs.delete(agentId));
    this.jobs.set(agentId, { done, controller });
    return result;
  }

  cancel(agentId: string): void {
    this.jobs.get(agentId)?.controller?.abort();
  }

  cancelAll(): void {
    for (const agentId of this.jobs.keys()) this.cancel(agentId);
  }

  async drain(): Promise<void> {
    await Promise.all([...this.jobs.values()].map(({ done }) => done));
  }
}

interface TurnPreflightOptions {
  dataDir: string;
  agentId: string;
  system: string;
  contextWindow?: number;
  newText?: string;
  /** Without it the estimate ignores a block the real request carries. */
  summary?: string;
  /** Its schema cost is added to the estimate. */
  tools?: unknown;
  ratio?: number;
  summarize?: Summarizer;
  onCompacted?: (span: TranscriptMessage[]) => void;
  signal?: AbortSignal;
}

interface TurnPreflightResult {
  compacted: boolean;
  tokensUsed: number;
  contextWindow: number;
  /** Cursor to use when assembling this turn's history (compaction moves it). */
  cursor: number;
}

/** Reads the session store, so it can throw: a failed read must fail the turn, not pass silently as "nothing to compact". */
export async function turnPreflight(
  opts: TurnPreflightOptions,
): Promise<TurnPreflightResult> {
  const meta = await getOrCreateMeta(opts.dataDir, opts.agentId);
  const from = Math.max(0, meta.cursor);
  // Only the pending window is estimated: it is exactly what the turn sends, so compaction decides on the real payload.
  const messages: EstimableMessage[] = (await loadTranscriptFrom(opts.dataDir, opts.agentId, from)).map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.raw !== undefined ? { raw: m.raw } : {}),
  }));
  const newText = (opts.newText ?? "").trim();
  if (newText !== "") {
    messages.push({ role: "user", content: newText });
  }
  const windowSize = opts.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const summary = (opts.summary ?? "").trim();
  const r = await preflightCompaction({
    dataDir: opts.dataDir,
    agentId: opts.agentId,
    system: summary === "" ? opts.system : `${opts.system}\n\n${summary}`,
    messages,
    windowSize,
    ...(opts.ratio === undefined ? {} : { ratio: opts.ratio }),
    ...(opts.tools === undefined ? {} : { tools: opts.tools }),
    ...(opts.summarize === undefined ? {} : { summarize: opts.summarize }),
    ...(opts.onCompacted === undefined ? {} : { onCompacted: opts.onCompacted }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
  return {
    compacted: r.compacted,
    tokensUsed: r.tokensUsed,
    contextWindow: r.windowSize,
    cursor: r.cursor ?? from,
  };
}
