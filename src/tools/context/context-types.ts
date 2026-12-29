import type { Designer } from "../../view/designer/designer.js";
import type { ApprovalReasonCode, TextParams } from "@kou/protocol";
import type { LanguageModel } from "ai";
import type { RoutineExecuteFn } from "../../routine/tool.js";
import type { ApprovalAnswer, Policy } from "../policy.js";
import type { ProcessRegistry } from "../process/process.js";
import type { BrowserSession } from "../browser/browser.js";
import type { ComputerController } from "../computer/index.js";
import type { BrowserHandoffHub } from "../browser/browser-handoff.js";
import type { SendRef } from "../send-message.js";
import type { AskRef } from "../ask-user.js";
import type { ReactRef } from "../send-message.js";
import type { Embedder } from "../../memory/search/embedder.js";
import type { Reranker } from "../../memory/search/reranker.js";
import type { MemoryOptions } from "../../memory/loader.js";
import type { RoutineJobRecord } from "../../routine/store.js";
import type { FieldClassifier } from "../../vault/detector.js";
import type { ModelCapabilities } from "../../llm/provider.js";
import type { GoogleService } from "../../integrations/google.js";

/** `missing`: the chat does not have that payment. */
export type SettledPayment = "marked" | "already" | "missing";

export interface ToolContext {
  dataDir: string;
  policy: Policy;
  agentId?: string;
  /** Where SOUL/USER/MEMORY live (defaults to dataDir). */
  memoryDir?: string;
  memoryOpts?: MemoryOptions;
  /** Char limits for USER/MEMORY writes (fallback 1375/2200). */
  memoryLimits?: { user?: number; memory?: number };
  /** Absent = keyword-only search. */
  memoryEmbedder?: Embedder | null;
  /** Absent = keep the fused order. */
  memoryReranker?: Reranker | null;
  approver?: PreApprover;
  nonInteractive?: boolean;
  ungated?: boolean;
  routineExecute?: RoutineExecuteFn;
  routineRecoverSessions?: boolean;
  routineModelError?: (profile?: string) => string | undefined;
  /** Names of configured model profiles the `routine` tool can assign. */
  routineProfiles?: readonly string[];
  /** Resolves a routine profile id or display name to its canonical id. */
  routineProfileId?: (input: string) => string | undefined;
  /** Model reference a routine uses for a profile; for manual-run output. */
  routineModelName?: (profile?: string) => string;
  /** Called after every mutation, so create/pause/edit/delete take effect in place. */
  routineStatus?: () => { name: string; nextRunAt?: string }[];
  routineSync?: (records: RoutineJobRecord[]) => void | Promise<void>;
  /** Called after the sessions tool creates or renames a session so connected apps refresh the list. */
  sessionsChanged?: () => void | Promise<void>;
  /** Script cwd override for tests. A test seam. */
  workdirRoot?: string;
  skillsDir?: string | readonly string[];
  processes?: ProcessRegistry;
  browser?: BrowserSession;
  browserHandoff?: BrowserHandoffHub;
  /** Shared desktop control state and lock for `computer`. */
  computer?: ComputerController;
  sendRef?: SendRef;
  startCall?: import("../call.js").StartCall;
  /** Marks in the chat what became of a payment, once. */
  settledPayment?: (payment: string, result: import("@kou/protocol").PaymentResult, reason?: string) => SettledPayment;
  /** Fallback outside a run; inside one the run scope's target wins. */
  askRef?: AskRef;
  viewRef?: import("../run-scope.js").ViewRef;
  reactRef?: ReactRef;
  /** Text-only auxiliary model wired to the main model (for example browser `ask`). */
  answerModel?: () => LanguageModel | undefined;
  /** Input modalities the active model accepts; unset means unknown (try it), false refuses it. */
  capabilities?: ModelCapabilities;
  /** Live transcription settings chosen in the app; overrides environment defaults. */
  transcribeSettings?: () => import("../../voice/transcribe.js").TranscribeRuntimeSettings;
  /** Read-only Google integration for the `gmail` and `calendar` tools. */
  google?: GoogleService;
  /** Classifies page fields with the session's own model; null when it cannot answer. */
  classifyFields?: FieldClassifier;
  /** Draws widgets and approval cards with the profile's model. */
  designer?: Designer;
  /** File mutation roots; omitted means any path the write policy allows. */
  writableRoots?: readonly string[];
  protectedWriteRoots?: readonly string[];
  readableRoots?: readonly string[];
  requireFreshReadForEdit?: boolean;
}

import type { VaultUse } from "../../vault/use.js";
export interface PreApprovalRequest {
  tool: string;
  args: unknown;
  /** What the person decides on when `args` only name the external tool being called. */
  shown?: unknown;
  /** The external tool behind `mcp`, in its own words. */
  about?: { name: string; description?: string };
  /** A saved account or card, and how the person picks another of those offered; false when it was not. `payment` names it for what is told later.
   * `automatic`: the person already allowed this use, so it is not asked. `used`: which one was used, once it happened, or null. */
  vault?: { use: VaultUse; automatic: boolean; used: Promise<string | null>; payment?: string; choose: (credentialId: string, automatic?: boolean) => boolean };
  reason: string;
  reasonCode?: ApprovalReasonCode;
  reasonParams?: TextParams;
  recovery?: ApprovalRecovery;
}

export interface ApprovalRecovery {
  call: { name: string; input: unknown };
  sessionId?: string;
  context: string;
}

export type PreApprover = (req: PreApprovalRequest) => Promise<ApprovalAnswer>;
