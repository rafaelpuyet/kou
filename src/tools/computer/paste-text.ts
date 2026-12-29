import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { log } from "../../logger.js";
import { tsWorkerExecArgv } from "../../worker-exec.js";
import type { ComputerBackend } from "./backend.js";

const SAVE_TIMEOUT_MS = 2_000;
const MODIFIER_WAIT_MS = 1_500;
/** What a program gets to take the text before it is asked again, and then given up on. */
const TAKE_MS = 2_000;
const PASTE_ATTEMPTS = 2;
/** Some programs read the clipboard several times for one paste. */
const TARGET_READ_MS = 3_000;

export type LoanRequest = { text: string } | { readWithinMs: number } | { restoreAfterMs: number };

/** The clipboard with what the person had already saved. `giveBack` must always be called. */
export interface ClipboardLoan {
  put(text: string, signal: AbortSignal): Promise<boolean>;
  /** Hands the text to whoever reads the clipboard; false when nobody does in that time. */
  taken(withinMs: number, signal: AbortSignal): Promise<boolean>;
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
    taken: (readWithinMs, limit) => ask({ readWithinMs }, limit),
    giveBack: (restoreAfterMs) => {
      if (returned) return;
      returned = true;
      if (child.connected) child.send({ restoreAfterMs } satisfies LoanRequest, () => undefined);
      child.unref();
      child.channel?.unref();
    },
  };
}

/** Pastes `text` into `window`; throws unless the window took it. */
export async function pasteText(
  backend: ComputerBackend,
  text: string,
  window: number,
  signal: AbortSignal,
  borrow: typeof borrowClipboard = borrowClipboard,
): Promise<void> {
  const loan = await borrow(signal);
  if (loan === null) throw new Error("the clipboard could not be saved, so it was not used");
  let pasted = false;
  try {
    const held = Date.now() + MODIFIER_WAIT_MS;
    while (backend.modifiersHeld?.() === true) {
      signal.throwIfAborted();
      if (Date.now() > held) throw new Error("a modifier key is still down");
      await sleep(20);
    }
    const ready = await loan.put(text, signal);
    signal.throwIfAborted();
    if (!ready) throw new Error("the clipboard changed or is busy");
    if (backend.paste === undefined) throw new Error("this computer cannot paste");
    for (let attempt = 0; attempt < PASTE_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted();
      if (backend.foregroundWindow() !== window) throw new Error("the target window lost focus before pasting");
      // Set before asking: a failure halfway may already have pasted, and the program still has to read.
      pasted = true;
      const taken = loan.taken(TAKE_MS, signal);
      backend.paste(window);
      if (await taken) return;
    }
    throw new Error("the target window did not take the text");
  } finally {
    loan.giveBack(pasted ? TARGET_READ_MS : 0);
  }
}
