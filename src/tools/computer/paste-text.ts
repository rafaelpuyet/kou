import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { log } from "../../logger.js";
import { tsWorkerExecArgv } from "../../worker-exec.js";
import type { ComputerBackend } from "./backend.js";

const VK_CONTROL = 0x11;
const VK_V = 0x56;
const SAVE_TIMEOUT_MS = 2_000;
const MODIFIER_WAIT_MS = 1_500;
/** Nothing tells when a program has read the clipboard, so a slower one would paste the old content. */
const TARGET_READ_MS = 3_000;

export type LoanRequest = { text: string } | { restoreAfterMs: number };

/** The clipboard with what the person had already saved. `giveBack` must always be called. */
export interface ClipboardLoan {
  put(text: string, signal: AbortSignal): Promise<boolean>;
  giveBack(afterMs: number): void;
}

let lastLoan: Promise<unknown> = Promise.resolve();

/** Saves the whole clipboard, or returns null without touching it when that is not possible. */
export async function borrowClipboard(signal: AbortSignal): Promise<ClipboardLoan | null> {
  const previous = lastLoan;
  let finished = (): void => undefined;
  lastLoan = new Promise<void>((resolve) => { finished = resolve; });
  await previous;
  if (signal.aborted) {
    finished();
    return null;
  }
  const entry = new URL(import.meta.url.endsWith(".ts") ? "./clipboard-process.ts" : "./clipboard-process.js", import.meta.url);
  // Detached: on Windows a normal child dies with the server, and the person's content with it.
  const child = fork(entry, { detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: tsWorkerExecArgv(entry) ?? [] });
  child.on("error", finished);
  child.once("exit", (code) => {
    if (code === 1) log.warn("[dictation] could not put the clipboard back");
    finished();
  });
  const ask = async (request: LoanRequest | null, limit: AbortSignal): Promise<boolean> => {
    const gone = new AbortController();
    const onExit = (): void => gone.abort();
    child.once("exit", onExit);
    try {
      const reply = once(child, "message", { signal: AbortSignal.any([limit, gone.signal]) });
      if (request !== null) child.send(request, () => undefined);
      return (await reply)[0] === true;
    } catch {
      return false;
    } finally {
      child.off("exit", onExit);
    }
  };
  if (!(await ask(null, AbortSignal.any([signal, AbortSignal.timeout(SAVE_TIMEOUT_MS)])))) {
    // Nothing was changed yet, and killing it frees a clipboard stuck on a hung program.
    child.kill();
    return null;
  }
  let returned = false;
  return {
    put: (text, limit) => ask({ text }, limit),
    giveBack: (restoreAfterMs) => {
      if (returned) return;
      returned = true;
      if (child.connected) child.send({ restoreAfterMs } satisfies LoanRequest, () => undefined);
      child.unref();
      child.channel?.unref();
    },
  };
}

/** Pastes `text` into `window`; false when nothing was sent, so the caller can type it. */
export async function pasteText(
  backend: ComputerBackend,
  text: string,
  window: number,
  signal: AbortSignal,
  borrow: typeof borrowClipboard = borrowClipboard,
): Promise<boolean> {
  if (backend.pastesWithCtrlV?.(window) !== true) return false;
  const loan = await borrow(signal);
  if (loan === null) return false;
  let pasted = false;
  try {
    const held = Date.now() + MODIFIER_WAIT_MS;
    while (backend.modifiersHeld?.() === true) {
      if (signal.aborted || Date.now() > held) return false;
      await sleep(20);
    }
    if (!(await loan.put(text, signal))) return false;
    signal.throwIfAborted();
    if (backend.foregroundWindow() !== window) throw new Error("the target window lost focus before pasting");
    backend.key(VK_CONTROL, true, false);
    try {
      backend.key(VK_V, true, false);
      pasted = true;
      backend.key(VK_V, false, false);
    } finally {
      backend.key(VK_CONTROL, false, false);
    }
    return true;
  } catch (err) {
    if (pasted) return true;
    throw err;
  } finally {
    loan.giveBack(pasted ? TARGET_READ_MS : 0);
  }
}
