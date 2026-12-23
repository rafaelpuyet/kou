// Lends the clipboard for one paste. It is its own process because another program can hang a
// clipboard read, and because it outlives a server that stops before the content is back.
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { putClipboardText, restoreClipboard, saveClipboard } from "./clipboard.js";
import type { LoanRequest } from "./paste-text.js";

const RETRY_MS = 20;
const RESTORE_ATTEMPTS = 250;

async function whenFree<T>(run: () => T | undefined, attempts = 25): Promise<T | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = run();
    if (result !== undefined) return result;
    await sleep(RETRY_MS);
  }
  return undefined;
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
  answer(put);
  if (put) {
    const end = await nextRequest();
    await sleep("restoreAfterMs" in end ? end.restoreAfterMs : 0);
    if ((await whenFree(() => restoreClipboard(saved), RESTORE_ATTEMPTS)) !== true) process.exitCode = 1;
  }
}
if (process.connected) process.disconnect();
