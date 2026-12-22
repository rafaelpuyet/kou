import { resolve } from "node:path";
import { BackgroundCompactions } from "../agent/preflight.js";
import type { CompactionJob } from "../agent/preflight.js";
import type { Channel, Incoming, Outgoing } from "./channel.js";
import type { BeforeTurn, GatewayOptions, ResumedTurnObserver } from "./gateway-types.js";
import type { GatewayState } from "./gateway-state.js";
import {
  DEFAULT_QUESTION_TIMEOUT_MS,
  abortInProgress,
  closeReviews,
  compactAfterTurn,
  drain,
  isBusy,
  stopSession,
  triggerReview,
} from "./gateway-state.js";
import { cancelPendingAsk, handleAnswerCallback } from "./gateway-ask.js";
import { incoming } from "./gateway-incoming.js";
import { schedule, resumeActiveTurns } from "./gateway-schedule.js";

export class Gateway {
  private readonly state: GatewayState;

  constructor(opts: GatewayOptions) {
    if (opts.channels.length === 0) throw new Error("[gateway] no channels registered");
    const channels = new Map<string, Channel>();
    for (const c of opts.channels) {
      const channelKey = c.name;
      if (channels.has(channelKey)) throw new Error(`[gateway] duplicate channel: ${channelKey}`);
      channels.set(channelKey, c);
    }
    const state: GatewayState = {
      channels,
      handle: opts.handle,
      session: opts.session,
      trace: opts.trace,
      metricsPath: opts.metricsDir === undefined ? undefined : resolve(opts.metricsDir, "metrics.jsonl"),
      afterTurn: opts.afterTurn,
      addOutputTokensFn: opts.addOutputTokens,
      forceReviewFn: opts.forceReview,
      resolveSession: opts.resolveSession,
      pendingAsks: new Map(),
      askToken: 0,
      questionTimeoutMs: opts.questionTimeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS,
      slots: new Map(),
      activeCheckpoints: new Map(),
      turnStore: opts.turnStore,
      reviewCtrl: new AbortController(),
      compactions: new BackgroundCompactions(),
      closed: false,
    };
    this.state = state;
    for (const c of channels.values()) {
      c.onAnswer?.((user, data) => handleAnswerCallback(state, c.name, user, data));
    }
  }

  channelNames(): string[] {
    return [...this.state.channels.keys()];
  }

  async drain(): Promise<void> {
    return drain(this.state);
  }

  compactAfterTurn(sessionId: string, compact: CompactionJob): void {
    compactAfterTurn(this.state, sessionId, compact);
  }

  isBusy(sessionId?: string): boolean {
    return isBusy(this.state, sessionId);
  }

  async incoming(msg: Incoming): Promise<Outgoing> {
    return incoming(this.state, msg);
  }

  /**
   * Queues a harness-injected turn (a subagent result): no aborting the turn in flight, no
   * overtaking a user message.
   */
  async schedule(msg: Incoming, beforeTurn?: BeforeTurn, shouldStart?: () => Promise<boolean>): Promise<Outgoing> {
    return schedule(this.state, msg, beforeTurn, shouldStart);
  }

  /** Resumes chat turns whose checkpoint survived the death of a previous process. */
  resumeActiveTurns(): void {
    resumeActiveTurns(this.state);
  }

  observeResumedTurns(observer: ResumedTurnObserver): void {
    this.state.resumedTurnObserver = observer;
  }

  /** Aborts the in-flight turns (shutdown): without it SIGTERM waits on a turn that may never end. */
  abortInProgress(): void {
    abortInProgress(this.state);
  }

  /** Ends whatever a deleted conversation still has running. */
  async stopSession(sessionId: string): Promise<void> {
    return stopSession(this.state, sessionId);
  }

  /** Triggers a review immediately (e.g. after compaction). */
  triggerReview(sessionId: string, user: string): void {
    triggerReview(this.state, sessionId, user);
  }

  /** Refuses further scheduled turns and closes the background reviews (shutdown). */
  close(): void {
    this.state.closed = true;
    this.state.compactions.cancelAll();
    for (const key of [...this.state.pendingAsks.keys()]) {
      cancelPendingAsk(this.state, key, new Error("[gateway] closed"));
    }
    closeReviews(this.state);
  }

  closeReviews(): void {
    closeReviews(this.state);
  }
}
