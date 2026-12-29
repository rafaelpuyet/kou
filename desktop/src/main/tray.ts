import { existsSync } from "node:fs";
import { join } from "node:path";
import { app, Menu, nativeImage, Tray, type BrowserWindow, type NativeImage } from "electron";
import type { LanguagePref, MainEvent } from "../shared/types";
import { mainMessages, resolveMainLanguage } from "./i18n";
import { trayIconPath, trayResourceDir } from "./resources";
import { resolveTray, type TrayState } from "./tray-state";

export interface TrayControllerDeps {
  getLanguage: () => LanguagePref;
  getMainWindow: () => BrowserWindow | null;
  showWindow: () => void;
  recoverDictation: () => void;
  broadcast: (event: MainEvent) => void;
  quit: () => void;
}

export class TrayController {
  private tray: Tray | null = null;
  private dictated = false;
  private state: TrayState = { working: false, unread: 0, attention: 0 };
  private readonly images = new Map<string, NativeImage>();

  constructor(private readonly deps: TrayControllerDeps) {}

  setState(working: boolean, unread: number, attention: number): void {
    if (
      this.state.working === working &&
      this.state.unread === unread &&
      this.state.attention === attention
    ) {
      return;
    }
    this.state = { working, unread, attention };
    this.refresh();
  }

  /** From now on there is a dictation to recover. */
  setDictated(): void {
    if (this.dictated) return;
    this.dictated = true;
    this.build();
  }

  private trayImage(file: string): NativeImage | null {
    const path = join(trayResourceDir(), file);
    if (!existsSync(path)) return null;
    const cached = this.images.get(path);
    if (cached) return cached;
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return null;
    this.images.set(path, image);
    return image;
  }

  private fallbackTrayImage(): NativeImage | null {
    const path = trayIconPath();
    if (!existsSync(path)) return null;
    const cached = this.images.get(path);
    if (cached) return cached;
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return null;
    this.images.set(path, image);
    return image;
  }

  refresh(): void {
    const presentation = resolveTray(
      this.state,
      resolveMainLanguage(this.deps.getLanguage(), app.getLocale()),
    );
    const mainWindow = this.deps.getMainWindow();
    if (process.platform === "win32" && mainWindow && !mainWindow.isDestroyed()) {
      const overlay = presentation.overlay ? this.trayImage(presentation.overlay) : null;
      mainWindow.setOverlayIcon(overlay, presentation.description);
      mainWindow.setProgressBar(presentation.progress, {
        mode: presentation.progress > 0 ? "indeterminate" : "none",
      });
    }
    const tray = this.tray;
    if (!tray || tray.isDestroyed()) return;
    const image =
      this.trayImage(presentation.file) ?? this.trayImage("normal.ico") ?? this.fallbackTrayImage();
    if (image) tray.setImage(image);
    tray.setToolTip(presentation.description ? `Kou · ${presentation.description}` : "Kou");
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  build(): void {
    const initialImage =
      this.trayImage(resolveTray(this.state).file) ??
      this.trayImage("normal.ico") ??
      this.fallbackTrayImage();
    if (!initialImage && !this.tray) return;
    if (!this.tray) {
      const created = new Tray(initialImage ?? nativeImage.createEmpty());
      created.on("click", () => this.deps.showWindow());
      created.on("double-click", () => this.deps.showWindow());
      this.tray = created;
    }
    this.refresh();
    const labels = mainMessages(
      resolveMainLanguage(this.deps.getLanguage(), app.getLocale()),
    );
    const tray = this.tray;
    if (!tray) return;
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: labels.trayOpen, click: () => this.deps.showWindow() },
        {
          label: labels.trayServer,
          click: () => {
            this.deps.showWindow();
            this.deps.broadcast({ type: "open-settings", section: "server" });
          },
        },
        ...(this.dictated ? [{ label: labels.trayLastDictation, click: () => this.deps.recoverDictation() }] : []),
        { type: "separator" },
        {
          label: labels.trayQuit,
          click: () => {
            this.deps.quit();
          },
        },
      ]),
    );
  }
}
