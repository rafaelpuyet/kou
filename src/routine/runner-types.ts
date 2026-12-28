import type { ChannelDelivery } from "../gateway/channel.js";
import type { TurnError } from "../gateway/turn-error.js";
import type { RoutineSkillConfigReader, RoutineSkillResolver } from "./jobs.js";
import type { RoutineView } from "./jobs.js";
import type { RoutineFailureKind } from "./executions.js";
import type { RoutineSession } from "./sessions.js";
import type { JobFn } from "./registry.js";
import type { RoutineJobRecord } from "./store.js";
import type { Policy } from "../tools/policy.js";
import type { SkillsPath } from "../skills/locate.js";
import type { RoutineScriptRunner } from "./script-runner.js";
import type { WakeAgent } from "./script-failure.js";

export interface RoutineRunnerTick {
  exhausted?: boolean;
  ok: boolean;
  silent: boolean;
  message: string;
  delivered: boolean;
  queued?: boolean;
  skipReason?: string;
  failureKind?: RoutineFailureKind;
  modelSkipped?: boolean;
  summary?: string;
  /** Occurrence a resent result belongs to, so the resend does not count as a newer one. */
  scheduledAt?: Date;
}

export interface RoutineExecuteOptions {
  signal?: AbortSignal;
  session?: RoutineSession;
  /** Clock time this scheduled run was due; absent on manual and notification runs. */
  scheduledAt?: Date;
  /** A notification case, carried as evidence in a fresh routine run. */
  notificationCase?: string;
  /** Case a notification-driven run is handling, stored on its session to resume it. */
  notification?: { id: string; revision: number };
}

interface RoutineNotification {
  status: ChannelDelivery;
  error?: string;
}

export interface RoutineDeliveryTarget {
  sessionId: string;
  view?: RoutineView;
}

export interface RoutineRunnerDeps {
  dataDir: string;
  recoverSessions?: boolean;
  agentId: string;
  /** Script cwd override for tests; default process.cwd(). */
  workdirRoot?: string;
  mainModel?: string | (() => string);
  getModelError?: (profile?: string) => string | undefined;
  skillsDir?: SkillsPath;
  readSkill?: RoutineSkillResolver;
  readConfig?: RoutineSkillConfigReader;
  execute?: (job: RoutineJobRecord, userMessage: string, opts?: RoutineExecuteOptions) => Promise<string>;
  notify?: (text: string, target?: RoutineDeliveryTarget) => Promise<RoutineNotification | void>;
  /** Repeats a delivery that failed on the persisted retry schedule; rejects when shutdown cuts the wait. */
  retryDelivery?: (session: RoutineSession, send: () => Promise<boolean>) => Promise<boolean>;
  /** The failure that left the person without what they expected, with the same event as a turn
   * failed: the app draws it as a card. Absent, the failure stays only in the log. */
  reportError?: (error: TurnError) => Promise<void> | void;
  /** Opens a turn in the routine's chat when its script breaks. */
  wakeAgent?: WakeAgent;
  /** Pre-run script runner (default: system shell). */
  runScript?: RoutineScriptRunner;
  /** Headless: a denied command must not run, and no policy means no proof — both deny. */
  policy?: Policy;
  scriptTimeoutMs?: number;
  now?: () => string;
  /** True once shutdown began: a run failing then was interrupted and resumes on the next start. */
  stopping?: () => boolean;
  trace?: (kind: string, detail: string) => Promise<void> | void;
}

export interface RoutineSyncDeps extends RoutineRunnerDeps {
  /** Behavior is product code, so only the enabled flag lives in the store. */
  nativeRoutines?: Record<string, JobFn>;
}

/** Mirrors the store's active set onto the running plan (register, adopt, drop) so a change
 * takes effect without a restart; the store stays the source of truth, the registry the copy. */
