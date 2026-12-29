import type { PaymentResult } from "@kou/protocol";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { WebSocketServer } from "ws";
import { log } from "../../logger.js";
import type { ApprovalAnswer } from "../../tools/policy.js";
import type { AskOutcome, AskQuestion } from "../../tools/ask-user.js";
import type { PreApprovalRequest } from "../../tools/context/context.js";
import type { BrowserHandoffHub } from "../../tools/browser/browser-handoff.js";
import type {
  Channel,
  ChannelErrorSource,
  DeliveryBubble,
  Incoming,
  Outgoing,
  ProgressEvent,
  TurnStatus,
} from "../channel.js";
import type { TurnError } from "../turn-error.js";
import type { CallOwner } from "../call/live.js";
import { CallInvites } from "../call/invites.js";
import { DeviceStore } from "./devices.js";
import { NotifyService } from "./notify.js";
import { EventQueue } from "./queue.js";
import type { ApprovalEntry, PrepareApproval, PushChannelContext } from "./context.js";
import type { PushOptions } from "./options.js";
import { loadInstanceId } from "./auth.js";
import { defaultTranscribe } from "./voice-uploads.js";
import { requestApproval } from "./approvals.js";
import { settledPayment } from "./vault-uses.js";
import type { SettledPayment } from "../../tools/context/context-types.js";
import { ask } from "./questions.js";
import {
  error,
  progress,
  react,
  send,
  sendBubbles,
  sessionsChanged,
  showView,
  subagents,
  turnStatus,
} from "./messages.js";
import { configureCall, ring } from "./call.js";
import {
  configureBrowserHandoff,
  listen,
  receive,
  stop,
} from "./lifecycle.js";
import { announcePairing } from "./pairing.js";
import { sessionOf } from "./session.js";
import { remoteAccessEnabled } from "./tunnel.js";

function sameSubagents(
  left: Array<{ id: string; name: string }>,
  right: Array<{ id: string; name: string }>,
): boolean {
  return left.length === right.length && left.every((item, index) => item.id === right[index]?.id && item.name === right[index]?.name);
}

export class PushChannel implements Channel {
  readonly name = "push";

  private handler: ((incoming: Incoming) => Promise<void>) | null = null;
  private server: Server | null = null;
  private live: PushChannelContext["live"] = null;
  private browserHub?: BrowserHandoffHub;
  private browserLive: WebSocketServer | null = null;
  private browserLiveAttached = false;
  private readonly approvals = new Map<string, ApprovalEntry>();
  private prepareApproval?: PrepareApproval;
  private readonly questionAudio = new Map<number, Promise<string | null>>();
  private bound = 0;
  private lifecycle?: AbortController;
  private tunnelAbort?: AbortController;
  private tunnelEnabled = false;
  private publicUrl?: string;
  private pairRenew?: ReturnType<typeof setTimeout>;
  private instanceName?: string;
  private readonly tickets = new Map<string, { token: string; expiresAt: number; scope: string }>();
  private readonly instanceId: string;
  private activeBySession = new Map<string, Array<{ id: string; name: string }>>();
  private hostToken: string | undefined;

  constructor(private readonly opts: PushOptions = {}) {
    // With a dataDir, devices and queue live on disk: they survive a restart. Without it
    // they stay in memory and the phone would have to pair again on every startup.
    const base = opts.dataDir;
    this.instanceId =
      opts.instanceId ??
      (base === undefined ? randomUUID() : loadInstanceId(join(base, "push", "instance.json")));
    this.publicUrl = opts.publicUrl;
    this.tunnelEnabled = remoteAccessEnabled(opts);
    this.instanceName = opts.name?.trim() || undefined;
    if (base !== undefined) {
      try {
        this.instanceName =
          readFileSync(join(base, "push", "instance-name.txt"), "utf8").trim() || this.instanceName;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    this.devices = opts.devices ?? new DeviceStore(base);
    this.queue =
      opts.queue ??
      new EventQueue(
        base === undefined ? undefined : join(base, "push", "queue.json"),
        opts.resumableTurnIds,
      );
    this.notify =
      base === undefined
        ? undefined
        : new NotifyService(
            base,
            {
              auth: (token) => this.devices.auth(token),
              activeIds: () =>
                this.devices
                  .list()
                  .filter((device) => !device.revoked)
                  .map((device) => device.id),
            },
            opts.relayUrl,
            { warn: (message) => log.warn(message) },
            opts.sessionName,
          );
    this.calls = new CallInvites(
      (event) => {
        const callSession = event.sessionId ?? sessionOf(this.ctx, undefined);
        const saved = this.queue.push({ ...event, sessionId: callSession });
        if (event.kind === "call-request") {
          const origin = event.initiatorTitle ?? event.initiator;
          this.queue.push({
            kind: "notice",
            sessionId: callSession,
            text: `[call started by ${origin}] ${event.reason}`,
            code: "call.started",
            params: {
              origin,
              ...(event.initiatorTitle !== undefined ? { initiatorTitle: event.initiatorTitle } : {}),
              ...(event.reason.trim() !== "" ? { reason: event.reason } : {}),
            },
          });
          void this.notify?.notify(event.reason || "is calling you", saved.id, "call-request", {
            callId: event.callId,
            sessionId: callSession,
            reason: event.reason,
            initiatorKind: event.initiatorKind,
            initiatorTitle: event.initiatorTitle,
            expiresAt: event.expiresAt,
            name: this.instanceName ?? "kou",
          });
        } else {
          if (!event.answered)
            this.queue.push({
              kind: "call",
              sessionId: callSession,
              callId: event.callId,
              durationSeconds: 0,
              turns: [],
              ending: "unanswered",
              ...this.queue.callOrigin(event.callId),
            });
          void this.notify?.notify("Call ended", saved.id, "call-request-done", {
            callId: event.callId,
            sessionId: callSession,
          });
        }
      },
      base,
      opts.callTimeout,
    );
    this.transcribe = opts.transcribe ?? defaultTranscribe();
  }

  private readonly devices: DeviceStore;
  private readonly notify?: NotifyService;
  private readonly queue: EventQueue;
  private readonly calls: CallInvites;
  private readonly transcribe: (audio: Uint8Array, name: string) => Promise<string | null>;
  private readonly activeUploads = new Set<string>();

  private get ctx(): PushChannelContext {
    return this as unknown as PushChannelContext;
  }

  get port(): number {
    return this.bound;
  }

  get store(): DeviceStore {
    return this.devices;
  }

  get events(): EventQueue {
    return this.queue;
  }

  configureCall(opts: {
    turn: (text: string, run: import("../call/live.js").VoiceTurn) => Promise<string>;
    speak: (text: string) => Promise<Uint8Array>;
    warm?: () => Promise<void>;
    hold?: () => () => void;
    language?: () => string;
  }): void {
    configureCall(this.ctx, opts);
  }

  ring(
    reason: string,
    context: string | undefined,
    initiator: string,
    signal?: AbortSignal,
    owner?: CallOwner,
    chatSessionId?: string,
  ) {
    return ring(this.ctx, reason, context, initiator, signal, owner, chatSessionId);
  }

  configureBrowserHandoff(hub: BrowserHandoffHub): void {
    configureBrowserHandoff(this.ctx, hub);
  }

  async listen(): Promise<number> {
    return listen(this.ctx);
  }

  receive(handler: (incoming: Incoming) => Promise<void>): void {
    receive(this.ctx, handler);
  }

  readonly supportsReplies = true;

  routineFailure(sessionId: string, job: string, attempt: number, cause: { profile: string; reason: string }): void {
    this.queue.push({
      kind: "notice", sessionId, params: { job, attempt: String(attempt), ...cause },
      code: attempt < 3 ? "routine.retry" : "routine.exhausted",
      text: attempt < 3 ? "Model unavailable. Retrying in five minutes." : "The routine failed after three attempts.",
    });
  }

  async send(out: Outgoing): Promise<"queued" | "failed"> {
    return send(this.ctx, out);
  }

  async react(_user: string, messageId: number, emoji: string): Promise<void> {
    return react(this.ctx, _user, messageId, emoji);
  }

  showView(view: { title: string; code: string; format: "html" | "svg"; sessionId?: string }): void {
    showView(this.ctx, view);
  }

  async sendBubbles(
    out: Outgoing & { bubbles: readonly DeliveryBubble[] },
  ): Promise<"delivered" | "failed"> {
    return sendBubbles(this.ctx, out);
  }

  turnStatus(event: TurnStatus): void {
    turnStatus(this.ctx, event);
  }

  subagentsChanged(items: Array<{ id: string; name: string; sessionId: string }>): void {
    const next = new Map<string, Array<{ id: string; name: string }>>();
    for (const { id, name, sessionId } of items) {
      const list = next.get(sessionId);
      if (list) list.push({ id, name });
      else next.set(sessionId, [{ id, name }]);
    }
    for (const sessionId of new Set([...this.activeBySession.keys(), ...next.keys()])) {
      const previous = this.activeBySession.get(sessionId) ?? [];
      const current = next.get(sessionId) ?? [];
      if (sameSubagents(previous, current)) continue;
      subagents(this.ctx, sessionId, current.length, current);
    }
    this.activeBySession = next;
  }

  sessionsChanged(): void {
    sessionsChanged(this.ctx);
  }

  error(event: TurnError, source?: ChannelErrorSource): void {
    error(this.ctx, event, source);
  }

  progress(_user: string, ev: ProgressEvent): void {
    progress(this.ctx, _user, ev);
  }

  requestApproval(
    _user: string,
    req: PreApprovalRequest,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<ApprovalAnswer> {
    return requestApproval(this.ctx, _user, req, signal, sessionId);
  }

  settledPayment(payment: string, result: PaymentResult, reason?: string): SettledPayment {
    return settledPayment(this.ctx, payment, result, reason);
  }

  configureApprovalRecovery(prepare: PrepareApproval): void {
    this.prepareApproval = prepare;
  }

  async ask(
    request: AskQuestion,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<AskOutcome> {
    return ask(this.ctx, request, signal, sessionId);
  }

  stop(): Promise<void> {
    const closed = stop(this.ctx);
    this.devices.close();
    return closed;
  }

  announcePairing(): void {
    announcePairing(this.ctx);
  }
}

export function createPushChannel(opts: PushOptions = {}): PushChannel {
  return new PushChannel(opts);
}
