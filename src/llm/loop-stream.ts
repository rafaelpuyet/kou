import { currentRunScope } from "../tools/run-scope.js";

/** The name reaches the retry log and the cut notice, so it must say what happened. */
export type ModelCallCap = "first-chunk" | "chunk" | "step";

/** Typed, so the turn tells a silent model apart from a provider failure. */
export class ModelCallTimeoutError extends Error {
  constructor(
    readonly cap: ModelCallCap,
    readonly ms: number,
  ) {
    super(
      cap === "first-chunk"
        ? `model call timeout: no content within ${ms} ms (first-chunk limit)`
        : cap === "chunk"
          ? `model call timeout: no content for ${ms} ms (chunk limit)`
          : `model call timeout: ${ms} ms step limit reached`,
    );
    this.name = "ModelCallTimeoutError";
  }
}


/** Any streamed content token keeps the watchdog alive: text, reasoning or tool arguments. */
function isVisibleContent(part: unknown): boolean {
  const p = part as { type?: string; text?: unknown; delta?: unknown };
  if (p.type === "text-delta" || p.type === "reasoning-delta") {
    return typeof p.text === "string" && p.text.length > 0;
  }
  if (p.type === "tool-input-delta") return typeof p.delta === "string" && p.delta.length > 0;
  return p.type === "tool-call";
}

function partToolCallId(part: unknown): string {
  return String((part as { toolCallId?: unknown }).toolCallId ?? "");
}

interface WatchModelStreamLimits {
  firstChunkMs: number;
  chunkMs: number;
  stepMs: number;
  /** The run is summarizing its context between steps: that call has its own watchdog. */
  busy?: (() => boolean) | undefined;
  /** The loop is over, by itself or cut. */
  onEnd?: () => void;
}

/** Cuts the stream when the provider stops streaming tokens. Reasoning and tool-input deltas count
 * as received content; tool execution is harness work, not silence. */
export async function* watchModelStream<T>(
  parts: AsyncIterable<T>,
  limits: WatchModelStreamLimits,
  onTimeout?: (err: ModelCallTimeoutError) => void,
): AsyncGenerator<T> {
  const iterator = parts[Symbol.asyncIterator]();
  const hasAsk = currentRunScope()?.askRef?.fn !== undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let step: ReturnType<typeof setTimeout> | undefined;
  let stepDueAt = 0;
  let pausedStep: number | undefined;
  let fired: ModelCallTimeoutError | undefined;
  const pendingTools = new Set<string>();
  const pendingQuestions = new Set<string>();
  let rejectDeadline!: (err: unknown) => void;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  deadline.catch(() => undefined);
  const clearSilence = (): void => {
    if (silence !== undefined) clearTimeout(silence);
    silence = undefined;
  };
  const clearStep = (): void => {
    if (step !== undefined) clearTimeout(step);
    step = undefined;
  };
  const fire = (cap: ModelCallCap, ms: number): void => {
    if (fired !== undefined) return;
    fired = new ModelCallTimeoutError(cap, ms);
    clearSilence();
    clearStep();
    onTimeout?.(fired);
    rejectDeadline(fired);
  };
  const armSilence = (cap: "first-chunk" | "chunk", ms: number): void => {
    clearSilence();
    if (fired !== undefined) return;
    silence = setTimeout(() => limits.busy?.() ? armSilence(cap, ms) : fire(cap, ms), ms);
  };
  const armStep = (remaining = limits.stepMs): void => {
    clearStep();
    if (fired !== undefined) return;
    stepDueAt = Date.now() + remaining;
    step = setTimeout(() => fire("step", remaining), remaining);
  };
  const pauseStepForQuestion = (id: string): void => {
    pendingQuestions.add(id);
    if (step === undefined) return;
    pausedStep = Math.max(0, stepDueAt - Date.now());
    clearStep();
  };
  const resumeStepAfterQuestion = (id: string): void => {
    if (!pendingQuestions.delete(id) || pendingQuestions.size > 0 || pausedStep === undefined) return;
    armStep(pausedStep);
    pausedStep = undefined;
  };
  armSilence("first-chunk", limits.firstChunkMs);
  armStep();
  try {
    while (true) {
      if (fired !== undefined) throw fired;
      const next = await Promise.race([iterator.next(), deadline]);
      if (next.done === true) return;
      const part = next.value as { type?: string; toolName?: string; toolCallId?: unknown } | null;
      const type = part?.type;
      if (type === "start-step") {
        pendingTools.clear();
        pendingQuestions.clear();
        pausedStep = undefined;
        armSilence("first-chunk", limits.firstChunkMs);
        armStep();
      } else if (type === "finish-step") {
        clearStep();
        pausedStep = undefined;
        if (pendingTools.size === 0) armSilence("first-chunk", limits.firstChunkMs);
      } else if (type === "tool-call") {
        const id = partToolCallId(part);
        pendingTools.add(id);
        if (part?.toolName === "call" || (hasAsk && part?.toolName === "clarify")) pauseStepForQuestion(id);
        clearSilence();
      } else if (type === "tool-result" || type === "tool-error" || type === "tool-output-denied") {
        const id = partToolCallId(part);
        pendingTools.delete(id);
        resumeStepAfterQuestion(id);
        if (pendingTools.size === 0) armSilence("chunk", limits.chunkMs);
      } else if (isVisibleContent(part) && pendingTools.size === 0) {
        armSilence("chunk", limits.chunkMs);
      }
      yield next.value;
    }
  } finally {
    clearSilence();
    clearStep();
    limits.onEnd?.();
    // Fire-and-forget: the stream may be suspended on a read that never settles; awaiting its `return` would hang the cut itself.
    try {
      void Promise.resolve(iterator.return?.(undefined as never)).catch(() => undefined);
    } catch {
      // best-effort cleanup
    }
  }
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  );
}
