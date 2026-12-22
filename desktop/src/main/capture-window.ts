import { BrowserWindow, screen, shell } from "electron";
import type { CaptureShot } from "../shared/types";
import { captureWindowBounds } from "./capture-source";

export interface CaptureWindowOptions {
  isDev: boolean;
  rendererUrl?: string;
  rendererFile: string;
  preloadPath: string;
  iconPath?: string;
  capture: () => Promise<CaptureShot>;
}

export interface CaptureWindow {
  open(): Promise<void>;
  focus(): boolean;
  current(): CaptureShot | null;
  retake(): Promise<CaptureShot>;
  close(): void;
  destroy(): void;
}

function cursorDisplay(): ReturnType<typeof screen.getDisplayNearestPoint> {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function overlayBoundsFor(shot: CaptureShot) {
  return captureWindowBounds(shot, cursorDisplay());
}

export function createCaptureWindow(options: CaptureWindowOptions): CaptureWindow {
  let win: BrowserWindow | null = null;
  let shot: CaptureShot | null = null;
  let opening: Promise<void> | null = null;

  const create = (initial: CaptureShot): BrowserWindow => {
    const bounds = overlayBoundsFor(initial);
    const created = new BrowserWindow({
      ...bounds,
      frame: false,
      transparent: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      title: "Kou",
      icon: options.iconPath,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: "#000000",
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: true,
      },
    });
    created.setAlwaysOnTop(true, "screen-saver");
    created.once("ready-to-show", () => {
      if (created.isDestroyed()) return;
      created.setBounds(bounds);
      created.show();
      created.focus();
    });
    created.on("closed", () => {
      if (win === created) {
        win = null;
        shot = null;
      }
    });
    created.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    created.webContents.on("will-navigate", (event, url) => {
      const current = created.webContents.getURL();
      if (url !== current) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      }
    });
    if (options.isDev && options.rendererUrl) {
      void created.loadURL(`${options.rendererUrl}#capture`);
    } else {
      void created.loadFile(options.rendererFile, { hash: "capture" });
    }
    win = created;
    return created;
  };

  const focusExisting = (): boolean => {
    if (!win || win.isDestroyed()) return false;
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
    return true;
  };

  return {
    open(): Promise<void> {
      if (focusExisting()) return Promise.resolve();
      if (opening) return opening;
      opening = (async () => {
        const next = await options.capture();
        if (win && !win.isDestroyed()) {
          shot = next;
          focusExisting();
          return;
        }
        shot = next;
        create(next);
      })().finally(() => {
        opening = null;
      });
      return opening;
    },

    focus: focusExisting,

    current(): CaptureShot | null {
      return shot;
    },

    async retake(): Promise<CaptureShot> {
      const target = win && !win.isDestroyed() ? win : null;
      if (target?.isVisible()) {
        target.hide();
        await new Promise((resolve) => setTimeout(resolve, 180));
      }
      const next = await options.capture();
      shot = next;
      if (target && !target.isDestroyed()) {
        target.setBounds(overlayBoundsFor(next));
        target.show();
        target.focus();
      }
      return next;
    },

    close(): void {
      if (win && !win.isDestroyed()) win.close();
    },

    destroy(): void {
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
      shot = null;
    },
  };
}
