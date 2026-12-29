import { BrowserWindow, screen, type WebContents } from "electron";
import type { DictationCommand, DictationPhase } from "../shared/dictation";
import {
  clampDictationHeight,
  DICTATION_FOCUS_RETURN_MS,
  DICTATION_REVIEW_MAX_HEIGHT,
  DICTATION_TOGGLE_DEBOUNCE_MS,
  dictationAutoHideMs,
  dictationBounds,
  dictationToggleCommand,
  type DictationWorkArea,
} from "./dictation";

export interface DictationWindowOptions {
  isDev: boolean;
  rendererUrl?: string;
  rendererFile: string;
  preloadPath: string;
  iconPath?: string;
  onDone?: () => void;
}

export interface DictationWindow {
  toggle(): void;
  /** Opens the panel with the text of the last dictation. */
  recover(): void;
  ready(): void;
  report(phase: DictationPhase): Promise<void>;
  resize(height: number): void;
  owns(sender: WebContents): boolean;
  destroy(): void;
}

function cursorWorkArea(): ReturnType<typeof screen.getPrimaryDisplay>["workArea"] {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
}

export function createDictationWindow(options: DictationWindowOptions): DictationWindow {
  let win: BrowserWindow | null = null;
  let phase: DictationPhase = "idle";
  let ready = false;
  let pending: DictationCommand[] = [];
  let hideTimer: NodeJS.Timeout | null = null;
  let lastToggle = 0;
  let workArea: DictationWorkArea | null = null;

  const clearHideTimer = (): void => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const send = (command: DictationCommand): void => {
    if (win && !win.isDestroyed()) win.webContents.send("kou:dictation", command);
  };

  const position = (target: BrowserWindow): void => {
    workArea = cursorWorkArea();
    target.setBounds(dictationBounds(workArea));
  };

  const create = (): BrowserWindow => {
    const created = new BrowserWindow({
      ...dictationBounds(screen.getPrimaryDisplay().workArea),
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      hasShadow: false,
      title: "Kou",
      icon: options.iconPath,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
      },
    });
    created.setContentProtection(true);
    created.setAlwaysOnTop(true, "screen-saver");
    created.on("closed", () => {
      if (win === created) {
        win = null;
        ready = false;
        pending = [];
        phase = "idle";
        workArea = null;
        clearHideTimer();
      }
    });
    created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    created.webContents.on("will-navigate", (event, url) => {
      const current = created.webContents.getURL();
      if (url !== current) event.preventDefault();
    });
    if (options.isDev && options.rendererUrl) {
      void created.loadURL(`${options.rendererUrl}#dictation`);
    } else {
      void created.loadFile(options.rendererFile, { hash: "dictation" });
    }
    win = created;
    return created;
  };

  return {
    toggle(): void {
      const now = Date.now();
      if (now - lastToggle < DICTATION_TOGGLE_DEBOUNCE_MS) return;
      lastToggle = now;
      const command = dictationToggleCommand(phase);
      if (command === "ignore") return;
      if (command === "start") {
        clearHideTimer();
        // Optimistic: a second press before the widget reports back should stop the recording.
        phase = "starting";
      }
      const target = win && !win.isDestroyed() ? win : create();
      target.setFocusable(false);
      // Stopping keeps the height of the live text that is still on screen.
      if (command !== "stop") position(target);
      if (!target.isVisible()) target.showInactive();
      if (ready) send(command);
      else pending.push(command);
    },

    recover(): void {
      if (dictationToggleCommand(phase) === "start") send("recover");
    },

    ready(): void {
      ready = true;
      const queued = pending;
      pending = [];
      for (const command of queued) send(command);
    },

    async report(next: DictationPhase): Promise<void> {
      const previous = phase;
      phase = next;
      clearHideTimer();
      if (next === "done") options.onDone?.();
      const target = win && !win.isDestroyed() ? win : null;

      if (target) {
        if (next === "review") {
          workArea ??= cursorWorkArea();
          target.setBounds(dictationBounds(workArea, DICTATION_REVIEW_MAX_HEIGHT));
          target.setFocusable(true);
          target.show();
          target.focus();
        } else if (previous === "review") {
          target.setFocusable(false);
          target.hide();
          if (next !== "idle") {
            // Hiding the focused widget hands the foreground back to the window that had
            // it before the review; wait for that before showing the status pill again.
            await new Promise((resolve) => setTimeout(resolve, DICTATION_FOCUS_RETURN_MS));
            if (win === target && !target.isDestroyed() && phase === next) {
              position(target);
              target.showInactive();
            }
          }
        } else if (previous === "transcribing" && workArea) {
          target.setBounds(dictationBounds(workArea));
        }
      }

      const delay = dictationAutoHideMs(next);
      if (delay === null) return;
      if (delay <= 0) {
        if (target && !target.isDestroyed()) target.hide();
        return;
      }
      hideTimer = setTimeout(() => {
        hideTimer = null;
        if (win && !win.isDestroyed()) win.hide();
      }, delay);
    },

    resize(height: number): void {
      if ((phase !== "review" && phase !== "recording" && phase !== "transcribing") || workArea === null) return;
      const target = win && !win.isDestroyed() ? win : null;
      if (!target) return;
      target.setBounds(dictationBounds(workArea, clampDictationHeight(height)));
    },

    owns(sender: WebContents): boolean {
      return win !== null && !win.isDestroyed() && win.webContents.id === sender.id;
    },

    destroy(): void {
      clearHideTimer();
      pending = [];
      ready = false;
      phase = "idle";
      workArea = null;
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}
