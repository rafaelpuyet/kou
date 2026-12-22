import type { ComputerBackend } from "./backend.js";

/** Types Unicode text into the focused control. All down/up events for the text are sent in
 *  one SendInput call, so the text appears at once without delays. Newlines become carriage
 *  returns so single-line fields never trigger extra actions. */
export async function typeText(
  backend: ComputerBackend,
  text: string,
  abort?: AbortSignal,
): Promise<number> {
  if (abort?.aborted === true) {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    (err as { code?: string }).code = "ABORT_ERR";
    throw err;
  }
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length === 0) return 0;
  backend.text(normalized);
  return normalized.length;
}
