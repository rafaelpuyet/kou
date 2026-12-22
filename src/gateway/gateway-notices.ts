import { addAbortListener } from "node:events";
import { redact } from "../logger.js";
import { formatInactivityMs, TurnInactivityError } from "./turn-liveness.js";

/** A newer message of the same session took the slot. */
export class SupersededInterrupt extends Error {
  /** Settles once the superseded message is in the transcript, which a later turn may do. */
  stored?: Promise<void>;

  constructor() {
    super("Turn interrupted by a new message");
    this.name = "SupersededInterrupt";
  }
}

/** A deliberate shutdown: the turn keeps its checkpoint, or its message its dispatch, for the next start. */
export class ServerShutdownInterrupt extends Error {
  constructor(message = "Turn interrupted by server shutdown") {
    super(message);
    this.name = "ServerShutdownInterrupt";
  }
}

export async function waitForTurn<T>(work: T | Promise<T>, signal: AbortSignal): Promise<T> {
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([aborted, work]);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

/** Harness notice for a failed turn: it must arrive even with the provider down. */
export const TURN_FAILED_NOTICE = "the turn stopped";

export function turnFailureReason(err: unknown): string {
  if (err instanceof TurnInactivityError) return `No activity for ${formatInactivityMs(err.ms)}`;
  // Cutting a turn on purpose is not a failure to tell anyone. A server
  // restart is: the turn was cut without the person asking.
  if (err instanceof Error && /^Turn interrupted by a new message/i.test(err.message)) {
    return "interrupted";
  }
  return redact(err instanceof Error ? err.message : String(err)).trim() || "Unknown turn error";
}

/** The failed turn's reason for text-only channels; apps draw an error card with its buttons. */
export function turnFailedNotice(detail: string): string {
  const reason = detail.trim().slice(0, 300);
  return `${TURN_FAILED_NOTICE}${reason === "" ? "" : `: ${reason}`}`;
}

/** Notice when the liveness guard cut the turn, so it is not mistaken for a provider failure. */
export function turnInactivityNotice(err: TurnInactivityError): string {
  return `the turn was stopped: no activity for ${formatInactivityMs(err.ms)} — try again`;
}
