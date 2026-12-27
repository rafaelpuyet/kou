
import type { LanguageModel } from "ai";
import { withFallback } from "../llm/fallback.js";
import { fork } from "../session/forks.js";
import type { ForkOptions, ForkResult } from "../session/forks.js";
import type { DelegateTaskForkFn } from "../subagents/delegate-task.js";

interface SubagentForkChainDeps {
  primary: () => string;
  /** Resolves a named model profile to its primary and fallback; absent = default pair. */
  resolveModel?: (profile?: string) => {
    model: string;
    fallback: string;
    observe?: import("../llm/fallback.js").ModelObserver;
    contextWindowOverride?: number | null;
    fallbackContextWindowOverride?: number | null;
  };
  createProviderFor: (model: string) => { model: LanguageModel };
  runFork?: (messages: Parameters<DelegateTaskForkFn>[0], opts: ForkOptions) => Promise<ForkResult>;
  env?: NodeJS.ProcessEnv;
}


export function createSubagentForkFn(deps: SubagentForkChainDeps): DelegateTaskForkFn {
  const runFork = deps.runFork ?? fork;
  return (messages, opts = {}) => {
    const { profile, ...forkOpts } = opts as ForkOptions & { profile?: string };
    const resolved = deps.resolveModel?.(profile);
    const primary = (resolved?.model ?? deps.primary() ?? "").trim();
    const fb = resolved !== undefined ? resolved.fallback.trim() : "";
    return withFallback({
      observe: resolved?.observe,
      primary,
      ...(fb !== "" ? { fallback: fb } : {}),
      ...(forkOpts.abortSignal !== undefined ? { signal: forkOpts.abortSignal } : {}),
      run: (m) => runFork(messages, {
        ...forkOpts,
        model: deps.createProviderFor(m).model,
        contextWindow: (m === primary ? resolved?.contextWindowOverride : resolved?.fallbackContextWindowOverride) ?? undefined,
      }),
    }).then((r) => r.result);
  };
}
