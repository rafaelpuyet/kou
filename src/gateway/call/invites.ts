import { randomUUID } from "node:crypto";
import type { CallOwner, LiveCallIdentity } from "./live.js";
import { routineTitle } from "../../routine/title.js";
import { endCallRecord, startCallRecord } from "./recording.js";
import { log } from "../../logger.js";

type CallResult = { id?: string; answered: boolean; reason?: string };
export type CallOrigin = Pick<CallOwner, "initiatorTitle" | "initiatorKind"> & { initiator: string };
type InviteEvent =
  | ({
      kind: "call-request";
      callId: string;
      reason: string;
      expiresAt: number;
      sessionId?: string;
    } & CallOrigin)
  | {
      kind: "call-request-done";
      callId: string;
      answered: boolean;
      sessionId?: string;
    };

interface Invitation {
  identity: LiveCallIdentity;
  accept: () => void;
  finish: (answered: boolean, reason?: string) => void;
}

export class CallInvites {
  private ringing?: Invitation;
  private answered?: Invitation;

  constructor(
    private readonly publish: (event: InviteEvent) => void,
    private readonly dataDir?: string,
    private readonly timeout = 30_000,
  ) {}

  request(reason: string, context: string | undefined, initiator: string, signal?: AbortSignal, owner?: CallOwner, chatSessionId?: string): Promise<CallResult> {
    signal?.throwIfAborted();
    if (this.ringing !== undefined || this.answered !== undefined) {
      return Promise.resolve({ answered: false, reason: "There is already an in-app call." });
    }
    const id = `call-${randomUUID()}`;
    const now = Date.now();
    const sessionId = chatSessionId !== undefined && chatSessionId.trim() !== "" ? chatSessionId : undefined;
    if (this.dataDir !== undefined) startCallRecord(this.dataDir, id, now, initiator);
    return new Promise((resolve) => {
      const abort = () => finish(false, "The call was interrupted.");
      const finish = (answered: boolean, failure?: string) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.ringing = undefined;
        this.answered = undefined;
        if (!answered) {
          const at = Date.now();
          if (this.dataDir !== undefined) {
            try {
              endCallRecord(this.dataDir, id, at, 0, null);
            } catch (err) {
              log.warn(`[call] could not save the unanswered result: ${String(err)}`);
            }
          }
          this.publish({
            kind: "call-request-done",
            callId: id,
            answered: false,
            ...(sessionId !== undefined ? { sessionId } : {}),
          });
        }
        resolve({ id, answered, ...(failure !== undefined ? { reason: failure } : {}) });
      };
      const timer = setTimeout(() => finish(false, "No device answered."), this.timeout);
      timer.unref?.();
      this.ringing = {
        identity: {
          id,
          initiator,
          owner,
          context: [reason, context].filter(Boolean).join("\n\n"),
          ...(sessionId !== undefined ? { chatSessionId: sessionId } : {}),
        },
        accept: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          this.publish({
            kind: "call-request-done",
            callId: id,
            answered: true,
            ...(sessionId !== undefined ? { sessionId } : {}),
          });
        },
        finish,
      };
      signal?.addEventListener("abort", abort, { once: true });
      const initiatorKind = owner?.initiatorKind ?? (initiator === "agent" ? "agent" : "routine");
      this.publish({
        kind: "call-request",
        callId: id,
        reason,
        initiator,
        initiatorKind,
        expiresAt: now + this.timeout,
        initiatorTitle: owner?.initiatorTitle ?? (initiatorKind === "agent" ? "Kou" : routineTitle(initiator)),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    });
  }

  take(id: string): LiveCallIdentity | undefined {
    const invite = this.ringing;
    if (invite?.identity.id !== id) return undefined;
    this.ringing = undefined;
    this.answered = invite;
    invite.accept();
    return invite.identity;
  }

  isRinging(id: string): boolean {
    return this.ringing?.identity.id === id;
  }

  isRingingAny(): boolean {
    return this.ringing !== undefined;
  }

  hangUp(id: string): void {
    if (this.answered?.identity.id === id) this.answered.finish(true);
  }

  stop(): void {
    this.ringing?.finish(false, "The channel shut down.");
    this.answered?.finish(true);
  }
}
