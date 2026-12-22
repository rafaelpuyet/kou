import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { CDPSession } from "patchright";
import { log } from "../../logger.js";
import type { BrowserSession } from "./browser.js";

export const HANDOFF_CONNECT_TIMEOUT_MS = 5 * 60_000;
export const HANDOFF_MAX_WORDS = 5;
const MAX_MESSAGE_CHARS = 500;

/** Counts whitespace-separated words in a handoff instruction. */
export function handoffWordCount(message: string): number {
  const trimmed = message.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}

export type HandoffOutcome =
  | { status: "confirmed" }
  | { status: "no-connection" }
  | { status: "cancelled" }
  | { status: "no-person" }
  | { status: "busy" };

export type HandoffCloseStatus = "confirmed" | "expired" | "cancelled";

/** The push channel publishes the card/notification in the chat that asked, and closes it there. */
export interface BrowserHandoffPublisher {
  open(handoffId: string, message: string, expiresAt: number, sessionId: string): number;
  close(handoffId: string, status: HandoffCloseStatus, sessionId: string): void;
}

interface PendingHandoff {
  id: string;
  message: string;
  runKey: string;
  targetSessionId: string;
  state: "waiting" | "connected" | "done";
  expiresAt: number;
  timer?: NodeJS.Timeout;
  viewer?: WebSocket;
  cdp?: CDPSession;
  resolve: (outcome: HandoffOutcome) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function printableKeyText(key: string, modifiers: number): string {
  if ([...key].length !== 1) return "";
  const alt = (modifiers & 1) !== 0;
  const ctrl = (modifiers & 2) !== 0;
  const meta = (modifiers & 4) !== 0;
  // AltGr arrives as Ctrl+Alt; Ctrl- or Alt-only combinations stay shortcuts.
  return meta || alt !== ctrl ? "" : key;
}

/**
 * One person-facing browser takeover at a time. The page stays headless; a viewer connects
 * over `/browser/live`, receives JPEG frames and sends pointer/keyboard input through CDP.
 */
export class BrowserHandoffHub {
  private publisher?: BrowserHandoffPublisher;
  private pending?: PendingHandoff;
  private readonly timeoutMs: number;

  constructor(
    private readonly browser: BrowserSession,
    opts: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? HANDOFF_CONNECT_TIMEOUT_MS;
  }

  setPublisher(publisher: BrowserHandoffPublisher): void {
    this.publisher = publisher;
  }

  get active(): boolean {
    return this.pending !== undefined;
  }

  request(message: string, runKey: string, signal?: AbortSignal, targetSessionId?: string): Promise<HandoffOutcome> {
    const body = message.trim().slice(0, MAX_MESSAGE_CHARS);
    if (body === "" || this.publisher === undefined) return Promise.resolve({ status: "no-person" });
    if (handoffWordCount(body) > HANDOFF_MAX_WORDS) {
      throw new Error(`browser 'handoff' message must be ${HANDOFF_MAX_WORDS} words or fewer`);
    }
    if (this.pending !== undefined) return Promise.resolve({ status: "busy" });
    if (signal?.aborted) return Promise.resolve({ status: "cancelled" });
    const id = randomUUID();
    const target = (targetSessionId ?? "").trim();
    const entry: PendingHandoff = {
      id,
      message: body,
      runKey,
      targetSessionId: target !== "" ? target : runKey,
      state: "waiting",
      expiresAt: Date.now() + this.timeoutMs,
      resolve: () => undefined,
    };
    const promise = new Promise<HandoffOutcome>((resolve) => {
      entry.resolve = resolve;
    });
    this.pending = entry;
    this.armTimer(entry);
    this.publisher.open(id, body, entry.expiresAt, entry.targetSessionId);
    if (signal !== undefined) {
      entry.signal = signal;
      entry.onAbort = () => this.finish(entry, { status: "cancelled" }, "cancelled");
      signal.addEventListener("abort", entry.onAbort, { once: true });
    }
    return promise;
  }

  private armTimer(entry: PendingHandoff): void {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.expiresAt = Date.now() + this.timeoutMs;
    entry.timer = setTimeout(() => {
      if (entry.state === "connected") return;
      this.finish(entry, { status: "no-connection" }, "expired");
    }, this.timeoutMs);
    entry.timer.unref?.();
  }

  private detachViewer(entry: PendingHandoff): void {
    const session = entry.cdp;
    entry.cdp = undefined;
    entry.viewer = undefined;
    if (session !== undefined) {
      void session.send("Page.stopScreencast").catch(() => undefined);
      void session.detach().catch(() => undefined);
    }
  }

  private finish(entry: PendingHandoff, outcome: HandoffOutcome, closeStatus: HandoffCloseStatus): void {
    if (entry.state === "done") return;
    entry.state = "done";
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    const ws = entry.viewer;
    this.detachViewer(entry);
    if (ws !== undefined) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "done", status: closeStatus }));
      }
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
    if (this.pending === entry) this.pending = undefined;
    try {
      this.publisher?.close(entry.id, closeStatus, entry.targetSessionId);
    } catch (err) {
      log.warn(`[handoff] close failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    entry.resolve(outcome);
  }

  /** Cancels an active request, e.g. when the channel stops. */
  cancelActive(): void {
    if (this.pending !== undefined) this.finish(this.pending, { status: "cancelled" }, "cancelled");
  }

  private reject(ws: WebSocket, message: string, code: number): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "error", message }));
    try {
      ws.close(code);
    } catch {
      // already closed
    }
  }

  async accept(ws: WebSocket, id: string): Promise<void> {
    const entry = this.pending;
    if (entry === undefined || entry.id !== id || entry.state === "done") {
      this.reject(ws, "This request is no longer active.", 1008);
      return;
    }
    if (entry.state === "connected") {
      this.reject(ws, "Another viewer is already connected.", 1009);
      return;
    }
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.state = "connected";
    entry.viewer = ws;
    ws.on("message", (raw) => {
      void this.onMessage(entry, raw);
    });
    ws.on("close", () => {
      if (entry.state !== "connected" || entry.viewer !== ws) return;
      this.detachViewer(entry);
      entry.state = "waiting";
      // Leaving the viewer without confirming keeps the request alive and restarts the wait.
      this.armTimer(entry);
    });
    const current = (): boolean => entry.state === "connected" && entry.viewer === ws;
    let cdp: CDPSession | undefined;
    try {
      const page = await this.browser.getPage(entry.runKey);
      if (!current()) return;
      cdp = await page.context().newCDPSession(page);
      if (!current()) {
        void cdp.detach().catch(() => undefined);
        return;
      }
      entry.cdp = cdp;
      const viewport = page.viewportSize();
      const size =
        viewport ?? (await page.evaluate(
          () => ({ width: window.innerWidth, height: window.innerHeight }),
          undefined,
          { isolatedContext: false },
        ));
      if (!current()) return;
      const width = Math.max(1, Math.round(size.width));
      const height = Math.max(1, Math.round(size.height));
      const send = (event: Record<string, unknown>): void => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
      };
      send({ type: "ready", width, height, message: entry.message });
      cdp.on("Page.screencastFrame", (params: { data: string; sessionId: number }) => {
        send({ type: "frame", data: params.data });
        void cdp?.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
      });
      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 70,
        maxWidth: width,
        maxHeight: height,
        everyNthFrame: 1,
      });
    } catch (err) {
      log.warn(`[handoff] viewer failed: ${err instanceof Error ? err.message : String(err)}`);
      if (entry.state === "connected" && entry.viewer === ws) {
        this.detachViewer(entry);
        entry.state = "waiting";
        this.reject(ws, "Could not open the browser view.", 1011);
        this.armTimer(entry);
      }
    }
  }

  private async onMessage(entry: PendingHandoff, raw: unknown): Promise<void> {
    if (entry.state !== "connected") return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(String(raw));
      if (typeof parsed !== "object" || parsed === null) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = text(msg.type);
    if (type === "confirm") {
      this.finish(entry, { status: "confirmed" }, "confirmed");
      return;
    }
    const cdp = entry.cdp;
    if (cdp === undefined) return;
    if (type === "mouse") {
      const action = text(msg.action);
      const event =
        action === "down" ? "mousePressed" : action === "up" ? "mouseReleased" : "mouseMoved";
      const rawButton = text(msg.button);
      const button: "left" | "right" | "middle" | "none" =
        rawButton === "right" || rawButton === "middle"
          ? rawButton
          : rawButton === "none" || (action === "move" && rawButton === "")
            ? "none"
            : "left";
      const buttons = button === "left" ? 1 : button === "right" ? 2 : button === "middle" ? 4 : 0;
      await cdp
        .send("Input.dispatchMouseEvent", {
          type: event,
          x: finite(msg.x),
          y: finite(msg.y),
          button,
          buttons,
          clickCount: action === "move" ? 0 : Math.max(1, Math.round(finite(msg.clickCount, 1))),
        })
        .catch(() => undefined);
      return;
    }
    if (type === "wheel") {
      await cdp
        .send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: finite(msg.x),
          y: finite(msg.y),
          deltaX: finite(msg.deltaX),
          deltaY: finite(msg.deltaY),
        })
        .catch(() => undefined);
      return;
    }
    if (type === "text") {
      const value = text(msg.text);
      if (value !== "") await cdp.send("Input.insertText", { text: value }).catch(() => undefined);
      return;
    }
    if (type === "key") {
      const action = text(msg.action);
      const key = text(msg.key);
      const code = text(msg.code);
      const vk = Math.round(finite(msg.vk));
      const modifiers = Math.round(finite(msg.modifiers));
      const typed = text(msg.text);
      const down = action !== "up";
      const fallback = down && typed === "" && key !== "Enter" ? printableKeyText(key, modifiers) : "";
      const enterText = !down ? typed : typed !== "" ? typed : key === "Enter" ? "\r" : fallback;
      await cdp
        .send("Input.dispatchKeyEvent", {
          type: !down ? "keyUp" : enterText !== "" ? "keyDown" : "rawKeyDown",
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          modifiers,
          ...(down && enterText !== "" ? { text: enterText, unmodifiedText: enterText } : {}),
        })
        .catch(() => undefined);
    }
  }
}
