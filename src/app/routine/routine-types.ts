import type { ModelCapabilities } from "../../llm/provider.js";
import type { McpCatalogEntry } from "../../mcp/tools.js";
import type { RoutineRegistry } from "../../routine/registry.js";
import type { RoutineJobRecord } from "../../routine/store.js";
import type { RoutineExecuteFn } from "../../routine/tool.js";
import type { Channel, Gateway } from "../../gateway/index.js";
import type { TranscriptMessage } from "../../session/index.js";
import type { DelegateTaskForkFn } from "../../subagents/delegate-task.js";
import type { BrowserSession } from "../../tools/browser/browser.js";
import type { BrowserHandoffHub } from "../../tools/browser/browser-handoff.js";
import type { StartCall } from "../../tools/call.js";
import type { ComputerController } from "../../tools/computer/index.js";
import type { Policy } from "../../tools/policy.js";
import type { ProcessRegistry } from "../../tools/process/process.js";
import type { ToolContext } from "../../tools/registry.js";
import type { ClassifyFn } from "../../tools/classify.js";
import type { ProviderFor } from "../turn/turn.js";

export interface RoutineModelChoice {
  observe?: import("../../llm/fallback.js").ModelObserver;
  model: string;
  fallback: string;
  modelError?: string;
  capabilities?: ModelCapabilities;
  profile?: string;
  reasoning?: string;
  fallbackReasoning?: string;
  contextWindowOverride?: number | null;
  fallbackContextWindowOverride?: number | null;
}

export interface RoutineDeps extends Pick<ToolContext, "memoryEmbedder" | "memoryReranker" | "capabilities" | "answerModel"> {
  health?: import("../models/profile-health.js").ProfileHealth;
  dataDir: string;
  policy: Policy;
  processes: ProcessRegistry;
  browser: BrowserSession;
  browserHandoff?: BrowserHandoffHub;
  computer: ComputerController;
  memoryLimits: { user: number; memory: number };
  skillsDirs: string[];
  routineExecRef: { fn?: RoutineExecuteFn };
  /** Late-bound live scheduler: a chat mutation reaches the running plan here. */
  routineSyncRef: { registry?: RoutineRegistry; fn?: (records: RoutineJobRecord[]) => void };
  /** Live external-tool catalog; routines reach it through codemode only. */
  mcpCatalog: () => McpCatalogEntry[];
  startCall?: StartCall;
  forkFn: DelegateTaskForkFn;
  createProviderFor: ProviderFor;
  getModel: () => string;
  getModelError: (profile?: string) => string | undefined;
  /** Resolves a routine's model profile to its model + fallback; absent = default model. */
  resolveModel?: (profile?: string) => RoutineModelChoice;
  /** Names of configured model profiles, exposed to the routine tool and delegate_task. */
  profileNames?: readonly string[];
  /** Resolves a profile id or display name to its canonical id. */
  resolveProfileId?: (input: string) => string | undefined;
  /** Decision model runner exposed only inside routine codemode. */
  classify?: ClassifyFn;
  enqueueJournal: (span: TranscriptMessage[], date?: string, timing?: string) => Promise<string | void>;
  afterRun?: (sessionId?: string) => void;
  channels: Channel[];
  gateway?: Gateway;
  systemChannel?: string;
  memoryDir?: string;
  workdirRoot?: string;
  /** Test seam. */
  runOnce?: typeof import("../../llm/loop.js").runOnce;
}
