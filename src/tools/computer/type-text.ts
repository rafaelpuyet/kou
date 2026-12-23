import { setTimeout as sleep } from "node:timers/promises";
import type { ComputerBackend } from "./backend.js";

/** A window queues about 10,000 input messages and corrupts what does not fit, so long text
 *  goes in bursts the target can read as they come. SendInput also blocks until every program
 *  watching the keyboard has seen each key, so bursts start at one character and stay there
 *  while the keys go slowly. */
const MAX_BURST_UNITS = 8;
const BURST_PAUSE_MS = 15;
const SLOW_BURST_MS = 50;

/** Types Unicode text into the focused control. Newlines become carriage returns so
 *  single-line fields never trigger extra actions. With `window`, typing stops when that
 *  window is no longer in front, so the rest never lands somewhere else. `progress` tells
 *  how much was typed when it stops halfway. */
export async function typeText(
  backend: ComputerBackend,
  text: string,
  abort?: AbortSignal,
  window?: number,
  progress: { typed: number } = { typed: 0 },
): Promise<number> {
  const checkAbort = (): void => {
    if (abort?.aborted !== true) return;
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    (err as { code?: string }).code = "ABORT_ERR";
    throw err;
  };
  checkAbort();
  const normalized = text.replace(/\r\n/g, "\n");
  let burst = 1;
  while (progress.typed < normalized.length) {
    if (progress.typed > 0) {
      await sleep(BURST_PAUSE_MS);
      checkAbort();
    }
    if (window !== undefined && backend.foregroundWindow() !== window) {
      throw new Error(`the target window lost focus after ${progress.typed} of ${normalized.length} characters`);
    }
    const part = normalized.slice(progress.typed, progress.typed + burst);
    const started = performance.now();
    backend.text(part);
    progress.typed += part.length;
    burst = performance.now() - started > SLOW_BURST_MS ? 1 : MAX_BURST_UNITS;
  }
  return normalized.length;
}
