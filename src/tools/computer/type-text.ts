import { setTimeout as sleep } from "node:timers/promises";
import type { ComputerBackend } from "./backend.js";

/** A window queues about 10,000 input messages and corrupts what does not fit, so long text
 *  goes in bursts the target can read as they come. */
const BURST_UNITS = 32;
const BURST_PAUSE_MS = 15;

/** Types Unicode text into the focused control. Newlines become carriage returns so
 *  single-line fields never trigger extra actions. With `window`, typing stops when that
 *  window is no longer in front, so the rest never lands somewhere else. */
export async function typeText(
  backend: ComputerBackend,
  text: string,
  abort?: AbortSignal,
  window?: number,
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
  if (normalized.length === 0) return 0;
  for (let offset = 0; offset < normalized.length; offset += BURST_UNITS) {
    if (offset > 0) {
      await sleep(BURST_PAUSE_MS);
      checkAbort();
    }
    if (window !== undefined && backend.foregroundWindow() !== window) {
      throw new Error(`the target window lost focus after ${offset} of ${normalized.length} characters`);
    }
    backend.text(normalized.slice(offset, offset + BURST_UNITS));
  }
  return normalized.length;
}
