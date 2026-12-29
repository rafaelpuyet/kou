// Lends the clipboard for one paste. It is its own process because another program can hang a
// clipboard read, and because it outlives a server that stops before the content is back.
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { clipboardIsFree, offerClipboardText, putClipboardText, restoreClipboard, saveClipboard, serveClipboardText } from "./clipboard.js";
import type { LoanRequest } from "./paste-text.js";

const RETRY_MS = 20;
const RESTORE_ATTEMPTS = 250;
const SERVE_MS = 5;
/** Programs that watch the clipboard open it on every change, and a paste meanwhile does nothing. */
const QUIET_MS = 60;
const QUIET_LIMIT_MS = 600;

async function whenFree<T>(run: () => T | undefined, attempts = 25): Promise<T | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = run();
    if (result !== undefined) return result;
    await sleep(RETRY_MS);
  }
  return undefined;
}

async function whenQuiet(): Promise<void> {
  const limit = Date.now() + QUIET_LIMIT_MS;
  let busy = Date.now();
  while (Date.now() - busy < QUIET_MS && Date.now() < limit) {
    await sleep(SERVE_MS);
    if (!clipboardIsFree()) busy = Date.now();
  }
}

async function readWithin(ms: number): Promise<boolean> {
  offerClipboardText();
  const limit = Date.now() + ms;
  while (!serveClipboardText() && Date.now() < limit) await sleep(SERVE_MS);
  return serveClipboardText();
}

const parentGone = once(process, "disconnect").then((): LoanRequest => ({ restoreAfterMs: 0 }));
const requests: LoanRequest[] = [];
let wake = (): void => undefined;
process.on("message", (message: LoanRequest) => {
  requests.push(message);
  wake();
});
const nextRequest = async (): Promise<LoanRequest> => {
  if (requests.length === 0) await Promise.race([parentGone, new Promise<void>((resolve) => { wake = resolve; })]);
  return requests.shift() ?? parentGone;
};
const answer = (ok: boolean): void => { if (process.connected) process.send?.(ok); };

const saved = await whenFree(saveClipboard);
answer(!!saved);
const request = saved ? await nextRequest() : undefined;
if (saved && request && "text" in request) {
  const put = (await whenFree(() => putClipboardText(request.text, saved))) === true;
  if (put) {
    const serving = setInterval(serveClipboardText, SERVE_MS);
    await whenQuiet();
    answer(true);
    let end = await nextRequest();
    while ("readWithinMs" in end) {
      answer(await readWithin(end.readWithinMs));
      end = await nextRequest();
    }
    await sleep("restoreAfterMs" in end ? end.restoreAfterMs : 0);
    if ((await whenFree(() => restoreClipboard(saved), RESTORE_ATTEMPTS)) !== true) process.exitCode = 1;
    clearInterval(serving);
  } else answer(false);
}
if (process.connected) process.disconnect();
