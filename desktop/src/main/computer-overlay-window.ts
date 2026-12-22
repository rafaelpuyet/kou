import { BrowserWindow, screen } from "electron";
import {
  overlayBounds,
  overlayDataUrl,
} from "./computer-overlay";
import type { MainLanguage } from "./i18n";

export interface ComputerOverlay {
  setActive(active: boolean): void;
  setLanguage(language: MainLanguage): void;
  destroy(): void;
}

export function createComputerOverlay(getLanguage: () => MainLanguage): ComputerOverlay {
  let win: BrowserWindow | null = null;
  let active = false;
  let language = getLanguage();

  const ensureWindow = (): BrowserWindow => {
    if (win && !win.isDestroyed()) return win;
    const bounds = overlayBounds(screen.getPrimaryDisplay().workArea);
    const created = new BrowserWindow({
      ...bounds,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      hasShadow: false,
      backgroundColor: "#00000000",
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    created.setIgnoreMouseEvents(true, { forward: false });
    created.setContentProtection(true);
    created.setAlwaysOnTop(true, "screen-saver");
    created.on("closed", () => {
      win = null;
    });
    void created.loadURL(overlayDataUrl(language)).catch(() => undefined);
    win = created;
    return created;
  };

  return {
    setActive(next: boolean): void {
      active = next;
      if (!next) {
        if (win && !win.isDestroyed()) win.hide();
        return;
      }
      language = getLanguage();
      const target = ensureWindow();
      target.setBounds(overlayBounds(screen.getPrimaryDisplay().workArea));
      target.setIgnoreMouseEvents(true, { forward: false });
      target.setContentProtection(true);
      target.showInactive();
    },

    setLanguage(next: MainLanguage): void {
      if (next === language) return;
      language = next;
      if (active && win && !win.isDestroyed()) {
        void win.loadURL(overlayDataUrl(language)).catch(() => undefined);
      }
    },

    destroy(): void {
      active = false;
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}
