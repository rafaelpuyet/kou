import { createHandleTurn } from "./turn/turn.js";
import { captureApprovalTools } from "../gateway/push/recovery.js";
import { DELEGATION_SYSTEM, filterDelegateTaskTools } from "../subagents/delegate-task.js";
import { withUsageOrigin } from "../tools/run-scope.js";
import type { Gateway } from "../gateway/index.js";
import type { AppBase } from "./app-bootstrap.js";
import type { ModelsSubsystem } from "./models/app-models.js";
import type { Journal } from "./app-journal.js";
import type { Tools } from "./app-tools.js";
import type { SubagentWiring } from "./app-goal-review.js";

interface TurnHandlersDeps {
  base: AppBase;
  models: ModelsSubsystem;
  journal: Journal;
  tools: Tools;
  systemChannel: string;
  gatewayRef: { current?: Gateway };
  subagentHandleTurnRef: SubagentWiring["subagentHandleTurnRef"];
}

export function createTurnHandlers({
  base,
  models,
  journal,
  tools,
  systemChannel,
  gatewayRef,
  subagentHandleTurnRef,
}: TurnHandlersDeps) {
  const { config, dataDir, state, memoryLimits } = base;
  const { registry, skillsDirs, computer } = tools;
  const common = {
    config, dataDir, skillsDirs, memoryLimits,
    createProviderFor: models.createProviderFor,
    resolveModel: models.resolveModel,
    computer,
    summarize: (w, prev, signal, context) =>
      withUsageOrigin("system", () => journal.compactSummarize(w, prev, signal, context)),
    compactionThreshold: () => state.compactionThreshold,
    enqueueJournal: journal.enqueueJournal,
  } satisfies Partial<Parameters<typeof createHandleTurn>[0]>;
  const handleTurn = createHandleTurn({
    ...common,
    systemChannel,
    get tools() {
      return captureApprovalTools(registry.toToolSet());
    },
    onCompacted: (span, sessionId) => {
      void journal.enqueueJournal(span);
      gatewayRef.current?.triggerReview(sessionId, "system");
    },
  });
  // Wire the subagent turn runner now that handleTurn exists: same pipeline as the
  // base agent (compaction at 80%, continuation, persistence) with the filtered
  // tools, no project context and no reviewer.
  const subagentHandleTurn = createHandleTurn({
    ...common,
    systemChannel: "subagent",
    get tools() {
      return filterDelegateTaskTools(registry.toToolSet());
    },
    skipProject: true,
    subagent: true,
    systemSuffix: DELEGATION_SYSTEM,
  });
  subagentHandleTurnRef.fn = subagentHandleTurn;
  return { handleTurn };
}

export type TurnHandlers = ReturnType<typeof createTurnHandlers>;
