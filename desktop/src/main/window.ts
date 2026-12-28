import { join } from "node:path";
import { app, BrowserWindow, screen, shell } from "electron";
import type { MainEvent, Prefs, WindowBounds } from "../shared/types";
import { prepareRefresh, type WindowRefresh } from "./refresh";
import { appIconPath } from "./resources";
import { readJsonFile, writeJsonFile } from "./storage";

const MIN_WIDTH = 760;
/** Below the height of a small laptop screen at 125% or 150%. */
const MIN_HEIGHT = 480;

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
  private saveTimer: NodeJS.Timeout | null = null;
  private listeners: Array<() => void> = [];
  private refresh: WindowRefresh | null = null;
  /** What the person chose: a minimized or hidden window no longer reports itself as maximized. */
  private maximized = false;

  constructor(private readonly deps: WindowControllerDeps) {}

  current(): BrowserWindow | null {
    return this.mainWindow;
  }

  setStatePath(path: string): void {
    this.statePath = path;
  }

  /** Takes over a window created by another build of the runtime. */
  adopt(win: BrowserWindow, refresh: boolean): void {
    this.mainWindow = win;
    this.maximized = win.isMaximized() || this.loadBounds().maximized === true;
    this.attach(win);
    if (refresh) this.refresh = prepareRefresh(win, join(import.meta.dirname, "../renderer/cover.html"));
  }

  /** Stops managing the window without closing it. */
  release(): BrowserWindow | null {
    const win = this.mainWindow;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    for (const remove of this.listeners.splice(0)) remove();
    this.refresh?.dispose();
    this.refresh = null;
    this.mainWindow = null;
    return win && !win.isDestroyed() ? win : null;
  }

  show(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.create();
      return;
    }
    if (!this.mainWindow.isVisible()) this.mainWindow.show();
    if (this.mainWindow.isMinimized()) this.mainWindow.restore();
    if (this.maximized && !this.mainWindow.isMaximized()) this.mainWindow.maximize();
    this.mainWindow.focus();
  }

  reload(): void {
    const refresh = this.refresh;
    this.refresh = null;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) void refresh?.run();
  }

  loadBounds(): WindowBounds {
    const stored = readJsonFile<Partial<WindowBounds>>(this.statePath, {});
    const { workArea } = screen.getPrimaryDisplay();
    const bounds: WindowBounds = {
      width: typeof stored.width === "number" ? stored.width : Math.min(1360, workArea.width),
      height: typeof stored.height === "number" ? stored.height : Math.min(860, workArea.height),
      x: typeof stored.x === "number" ? stored.x : undefined,
      y: typeof stored.y === "number" ? stored.y : undefined,
      maximized: stored.maximized === true,
    };
    bounds.width = Math.max(MIN_WIDTH, bounds.width);
    bounds.height = Math.max(MIN_HEIGHT, bounds.height);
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
    writeJsonFile(this.statePath, { ...this.mainWindow.getNormalBounds(), maximized: this.maximized });
  }

  create(): void {
    const bounds = this.loadBounds();
    this.mainWindow = new BrowserWindow({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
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
    this.maximized = bounds.maximized === true;
    this.mainWindow.once("ready-to-show", () => {
      if (!process.argv.includes("--tray")) this.show();
    });

    this.attach(this.mainWindow);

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

  private attach(win: BrowserWindow): void {
    const listen = (target: NodeJS.EventEmitter, event: string, listener: (...args: any[]) => void) => {
      target.on(event, listener);
      this.listeners.push(() => target.removeListener(event, listener));
    };
    const on = listen.bind(null, win);
    on("show", () => this.deps.refreshTray());
    on("restore", () => this.deps.refreshTray());
    on("minimize", () => this.deps.refreshTray());

    on("close", (event: Electron.Event) => {
      if (this.deps.state.quitting) return;
      if (this.deps.getPrefs().closeToTray) {
        event.preventDefault();
        this.saveBounds();
        win.hide();
        return;
      }
      this.saveBounds();
      this.deps.state.quitting = true;
    });

    on("closed", () => {
      this.mainWindow = null;
    });

    const scheduleSave = () => {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.saveBounds(), 400);
    };
    const notifyWindowState = () => {
      this.deps.broadcast({ type: "window-state", maximized: win.isMaximized() });
    };
    on("resize", scheduleSave);
    on("move", scheduleSave);
    on("maximize", () => {
      this.maximized = true;
      scheduleSave();
      notifyWindowState();
    });
    on("unmaximize", () => {
      this.maximized = false;
      scheduleSave();
      notifyWindowState();
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    listen(win.webContents, "will-navigate", (event: Electron.Event, url: string) => {
      const current = win.webContents.getURL();
      if (url !== current) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      }
    });
  }
}
