import { join } from "node:path";
import { app, BrowserWindow, screen, shell } from "electron";
import type { MainEvent, Prefs, WindowBounds } from "../shared/types";
import { appIconPath } from "./resources";
import { readJsonFile, writeJsonFile } from "./storage";

export interface WindowControllerDeps {
  state: { quitting: boolean };
  isDev: boolean;
  appId: string;
  getPrefs: () => Prefs;
  broadcast: (event: MainEvent) => void;
  refreshTray: () => void;
}

export class WindowController {
  private mainWindow: BrowserWindow | null = null;
  private statePath = "";

  constructor(private readonly deps: WindowControllerDeps) {}

  current(): BrowserWindow | null {
    return this.mainWindow;
  }

  setStatePath(path: string): void {
    this.statePath = path;
  }

  show(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.create();
      return;
    }
    if (!this.mainWindow.isVisible()) this.mainWindow.show();
    if (this.mainWindow.isMinimized()) this.mainWindow.restore();
    this.mainWindow.focus();
  }

  reload(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.webContents.reload();
  }

  loadBounds(): WindowBounds {
    const stored = readJsonFile<Partial<WindowBounds>>(this.statePath, {});
    const bounds: WindowBounds = {
      width: typeof stored.width === "number" ? stored.width : 1360,
      height: typeof stored.height === "number" ? stored.height : 860,
      x: typeof stored.x === "number" ? stored.x : undefined,
      y: typeof stored.y === "number" ? stored.y : undefined,
      maximized: stored.maximized === true,
    };
    bounds.width = Math.max(760, bounds.width);
    bounds.height = Math.max(600, bounds.height);
    if (bounds.x !== undefined && bounds.y !== undefined) {
      const displays = screen.getAllDisplays();
      const visible = displays.some((display) => {
        const area = display.workArea;
        return (
          bounds.x! >= area.x - 50 &&
          bounds.y! >= area.y - 50 &&
          bounds.x! < area.x + area.width - 100 &&
          bounds.y! < area.y + area.height - 100
        );
      });
      if (!visible) {
        bounds.x = undefined;
        bounds.y = undefined;
      }
    }
    return bounds;
  }

  saveBounds(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const maximized = this.mainWindow.isMaximized();
    const bounds = maximized ? this.mainWindow.getNormalBounds() : this.mainWindow.getBounds();
    writeJsonFile(this.statePath, { ...bounds, maximized });
  }

  create(): void {
    const bounds = this.loadBounds();
    this.mainWindow = new BrowserWindow({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      minWidth: 760,
      minHeight: 600,
      title: "Kou",
      icon: appIconPath(),
      frame: false,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: "#141414",
      webPreferences: {
        preload: join(import.meta.dirname, "../preload/index.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: true,
      },
    });

    if (process.platform === "win32" && app.isPackaged) {
      this.mainWindow.setAppDetails({
        appId: this.deps.appId,
        appIconPath: appIconPath(),
        relaunchCommand: `"${process.execPath}"`,
        relaunchDisplayName: "Kou",
      });
    }
    if (bounds.maximized) this.mainWindow.maximize();
    this.mainWindow.on("show", () => this.deps.refreshTray());
    this.mainWindow.on("restore", () => this.deps.refreshTray());
    this.mainWindow.on("minimize", () => this.deps.refreshTray());

    this.mainWindow.once("ready-to-show", () => {
      if (!process.argv.includes("--tray")) this.mainWindow?.show();
    });

    this.mainWindow.on("close", (event) => {
      if (this.deps.state.quitting) return;
      if (this.deps.getPrefs().closeToTray) {
        event.preventDefault();
        this.saveBounds();
        this.mainWindow?.hide();
        return;
      }
      this.saveBounds();
      this.deps.state.quitting = true;
    });

    this.mainWindow.on("closed", () => {
      this.mainWindow = null;
    });

    let saveTimer: NodeJS.Timeout | null = null;
    const scheduleSave = () => {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => this.saveBounds(), 400);
    };
    const notifyWindowState = () => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.deps.broadcast({ type: "window-state", maximized: this.mainWindow.isMaximized() });
      }
    };
    this.mainWindow.on("resize", scheduleSave);
    this.mainWindow.on("move", scheduleSave);
    this.mainWindow.on("maximize", () => {
      scheduleSave();
      notifyWindowState();
    });
    this.mainWindow.on("unmaximize", () => {
      scheduleSave();
      notifyWindowState();
    });

    this.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    this.mainWindow.webContents.on("will-navigate", (event, url) => {
      const current = this.mainWindow?.webContents.getURL() ?? "";
      if (url !== current) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      }
    });

    const previewHash = process.env.KOU_PREVIEW?.trim();
    if (this.deps.isDev && process.env.ELECTRON_RENDERER_URL) {
      const base = process.env.ELECTRON_RENDERER_URL;
      void this.mainWindow.loadURL(previewHash ? `${base}#${previewHash}` : base);
    } else {
      void this.mainWindow.loadFile(
        join(import.meta.dirname, "../renderer/index.html"),
        previewHash ? { hash: previewHash } : undefined,
      );
    }
  }
}
