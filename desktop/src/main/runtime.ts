import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, BrowserWindow, Menu, nativeImage, session, shell as system } from "electron";
import type { CaptureShot, CaptureTarget, MainEvent, Prefs } from "../shared/types";
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_DICTATION_SHORTCUT } from "../shared/shortcut";
import { captureCursorDisplay } from "./capture";
import { createCaptureWindow } from "./capture-window";
import { createDictationWindow } from "./dictation-window";
import { DeviceKey } from "./device-key";
import { HostController, LOCAL_SERVER_URL } from "./host";
import { resolveMainLanguage } from "./i18n";
import { InstanceStore } from "./instances";
import { registerIpc, removeIpcHandlers } from "./ipc";
import { PrefsStore } from "./prefs";
import { createComputerOverlay } from "./computer-overlay-window";
import { appIconPath } from "./resources";
import type { Runtime, RuntimeHandover, RuntimeShell } from "./runtime-contract";
import { ShortcutController } from "./shortcuts";
import { readJsonFile, writeJsonFile } from "./storage";
import { TrayController } from "./tray";
import { DesktopUpdater, waitForServerIdle, writeBridgeStatus } from "./updater";
import { handleWidgetProtocol, releaseWidgetProtocol } from "./widget-protocol";
import { WindowController } from "./window";

const isDev = !app.isPackaged;
const appId = "com.kou.desktop";
const rendererFile = join(import.meta.dirname, "../renderer/index.html");
const preloadPath = join(import.meta.dirname, "../preload/index.cjs");

/** Version of the build this code belongs to; `app.getVersion()` keeps the one the process started with. */
function installedVersion(): string {
  const manifest = readJsonFile<{ version?: string }>(join(import.meta.dirname, "../../package.json"), {});
  return manifest.version ?? app.getVersion();
}

function broadcast(event: MainEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("kou:event", event);
  }
}

function applyLoginItem(prefs: Prefs): void {
  // Only the installed app manages Windows autostart; dev runs must not overwrite the user's entry.
  if (process.platform !== "win32" || !app.isPackaged) return;
  app.setLoginItemSettings({
    openAtLogin: prefs.startAtLogin,
    path: process.execPath,
    args: ["--tray"],
    name: "Kou",
  });
}

function createRequestedShortcut(): void {
  if (process.platform !== "win32" || !app.isPackaged || !process.argv.includes("--create-shortcut")) return;
  const shortcut = join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "Kou.lnk");
  system.writeShortcutLink(shortcut, "create", {
    target: process.execPath,
    cwd: dirname(process.execPath),
    icon: appIconPath(),
    iconIndex: 0,
    appUserModelId: appId,
  });
}

/** E2E seam: a fixture PNG replaces the screen capture and opens the editor on boot. */
function fixtureCapture(path: string): CaptureShot {
  const bytes = readFileSync(path);
  const image = nativeImage.createFromBuffer(bytes);
  const { width, height } = image.getSize();
  return { bytes: new Uint8Array(bytes), width, height, mime: "image/png" };
}

function createUpdater(shell: RuntimeShell, userDataDir: string, host: HostController): DesktopUpdater {
  const dataDir = host.dataPath();
  let hostWasActive = false;
  const updater: DesktopUpdater = new DesktopUpdater({
    version: installedVersion(),
    userDataDir,
    resourcesDir: app.isPackaged ? process.resourcesPath : null,
    dataDir,
    // While an update is applied this instance outlives its own runtime, so the hooks always
    // act on the one that is running at that moment.
    hooks: {
      waitForIdle: async () => {
        if (dataDir !== null) await waitForServerIdle(dataDir, LOCAL_SERVER_URL);
      },
      stopServer: async (rollback) => {
        if (!rollback) {
          const status = host.status();
          hostWasActive = status.enabled && (status.state === "running" || status.state === "starting");
        }
        await shell.current().stopServer();
      },
      startServer: async () => {
        if (!hostWasActive) return true;
        return !shell.lifecycle.quitting && shell.current().startServer();
      },
      loadRuntime: () => shell.replace(),
      restoreRuntime: () => shell.restore(updater),
      reloadRenderer: () => shell.commit(),
    },
    onStatus: (status) => {
      if (dataDir !== null) writeBridgeStatus(dataDir, status);
      broadcast({ type: "update-status", status });
    },
  });
  return updater;
}

export async function startRuntime(shell: RuntimeShell, handover: RuntimeHandover): Promise<Runtime> {
  const boot = handover.window === null;
  const userDataDir = app.getPath("userData");
  const prefsStore = new PrefsStore(userDataDir);
  const language = () => resolveMainLanguage(prefsStore.get().language, app.getLocale());
  const captureTargetPath = join(userDataDir, "capture-target.json");
  const windows = new WindowController({
    state: shell.lifecycle,
    isDev,
    appId,
    getPrefs: () => prefsStore.get(),
    broadcast,
    refreshTray: () => trayController.refresh(),
  });
  windows.setStatePath(join(userDataDir, "window-state.json"));
  const trayController = new TrayController({
    getLanguage: () => prefsStore.get().language,
    getMainWindow: () => windows.current(),
    showWindow: () => windows.show(),
    recoverDictation: () => dictationWindow.recover(),
    broadcast,
    quit: shell.quit,
  });
  const shortcuts = new ShortcutController({
    openCapture: () => void openCaptureEditor(),
    toggleDictation: () => dictationWindow.toggle(),
  });
  const computerOverlay = createComputerOverlay(language);
  const captureFixture = (process.env.KOU_E2E_CAPTURE ?? "").trim();
  const windowOptions = {
    isDev,
    rendererUrl: process.env.ELECTRON_RENDERER_URL,
    rendererFile,
    preloadPath,
    iconPath: appIconPath(),
  };
  const captureWindow = createCaptureWindow({
    ...windowOptions,
    capture: captureFixture !== "" ? async () => fixtureCapture(captureFixture) : captureCursorDisplay,
  });
  const dictationWindow = createDictationWindow({ ...windowOptions, onDone: () => trayController.setDictated() });
  const host = new HostController({
    userDataDir,
    appRoot: app.getAppPath(),
    packaged: app.isPackaged,
    enabled: prefsStore.get().hostEnabled,
    onStatus: (status) => broadcast({ type: "host-status", status }),
  });
  const updater = (handover.updater as DesktopUpdater | undefined) ?? createUpdater(shell, userDataDir, host);

  async function openCaptureEditor(): Promise<void> {
    if (captureWindow.focus()) return;
    try {
      await captureWindow.open();
    } catch (error) {
      console.error("[capture] screen capture failed:", error);
    }
  }

  function onPrefsChanged(prefs: Prefs): void {
    applyLoginItem(prefs);
    if (prefs.hostEnabled !== host.status().enabled) void host.setEnabled(prefs.hostEnabled);
    computerOverlay.setLanguage(language());
    if (prefs.captureShortcut !== shortcuts.captureRequested) {
      const wanted = prefs.captureShortcut;
      if (!shortcuts.applyCapture(wanted)) {
        prefsStore.set({ captureShortcut: shortcuts.captureShortcut ?? DEFAULT_CAPTURE_SHORTCUT });
        broadcast({ type: "capture-shortcut-error", accelerator: wanted });
      }
    }
    if (prefs.dictationShortcut !== shortcuts.dictationRequested) {
      const wanted = prefs.dictationShortcut;
      if (!shortcuts.applyDictation(wanted)) {
        prefsStore.set({ dictationShortcut: shortcuts.dictationShortcut ?? DEFAULT_DICTATION_SHORTCUT });
        broadcast({ type: "dictation-shortcut-error", accelerator: wanted });
      }
    }
    trayController.build();
  }

  async function release(): Promise<BrowserWindow | null> {
    windows.saveBounds();
    updater.stop();
    await host.shutdown();
    shortcuts.unregisterAll();
    captureWindow.destroy();
    dictationWindow.destroy();
    computerOverlay.destroy();
    trayController.destroy();
    removeIpcHandlers();
    releaseWidgetProtocol();
    return windows.release();
  }

  try {
    handleWidgetProtocol();
    if (boot) createRequestedShortcut();
    registerIpc({
      prefs: prefsStore,
      instances: new InstanceStore(userDataDir),
      host,
      updater,
      deviceKey: new DeviceKey(userDataDir),
      capture: {
        open: async (target) => {
          writeJsonFile(captureTargetPath, target);
          const window = windows.current();
          window?.setOpacity(0);
          try {
            await new Promise((done) => setTimeout(done, 180));
            await openCaptureEditor();
          } finally {
            if (window && !window.isDestroyed()) window.setOpacity(1);
          }
        },
        current: () => captureWindow.current(),
        retake: () => captureWindow.retake(),
        close: () => captureWindow.close(),
        rememberTarget: (target) => writeJsonFile(captureTargetPath, target),
        defaultTarget: () => {
          const stored = readJsonFile<Partial<CaptureTarget>>(captureTargetPath, {});
          return typeof stored.instanceId === "string" && typeof stored.sessionId === "string"
            ? { instanceId: stored.instanceId, sessionId: stored.sessionId }
            : null;
        },
        openSession: (target) => {
          windows.show();
          broadcast({ type: "open-session", instanceId: target.instanceId, sessionId: target.sessionId });
        },
      },
      dictation: dictationWindow,
      getWindow: () => windows.current(),
      broadcast,
      showWindow: () => windows.show(),
      setTrayState: (working, unread, attention) => trayController.setState(working, unread, attention),
      setComputerActive: (active) => computerOverlay.setActive(active),
      onPrefsChanged,
    });

    applyLoginItem(prefsStore.get());
    shortcuts.applyCapture(prefsStore.get().captureShortcut);
    shortcuts.applyDictation(prefsStore.get().dictationShortcut);

    Menu.setApplicationMenu(null);
    if (handover.window) windows.adopt(handover.window, handover.updater === undefined);
    else windows.create();
    trayController.build();
    if (captureFixture !== "") {
      (globalThis as { __kouOpenCapture?: () => Promise<void> }).__kouOpenCapture = openCaptureEditor;
    }

    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      const allowed = new Set(["media", "clipboard-sanitized-write", "notifications", "fullscreen"]);
      callback(allowed.has(permission));
    });
  } catch (error) {
    await release();
    throw error;
  }

  return {
    showWindow: () => windows.show(),
    startServer: async () => (await host.start()).state === "running",
    stopServer: async () => {
      await host.stop();
    },
    resume: (reload) => {
      if (boot) void host.ensureStarted();
      updater.start();
      if (reload) windows.reload();
    },
    release,
  };
}
