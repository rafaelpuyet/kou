import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  session,
  shell,
} from "electron";
import type { CaptureShot, CaptureTarget, MainEvent, Prefs } from "../shared/types";
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_DICTATION_SHORTCUT } from "../shared/shortcut";
import { captureCursorDisplay } from "./capture";
import { createCaptureWindow, type CaptureWindow } from "./capture-window";
import { createDictationWindow, type DictationWindow } from "./dictation-window";
import { DeviceKey } from "./device-key";
import { HostController } from "./host";
import { resolveMainLanguage } from "./i18n";
import { InstanceStore } from "./instances";
import { registerIpc } from "./ipc";
import { PrefsStore } from "./prefs";
import { createComputerOverlay, type ComputerOverlay } from "./computer-overlay-window";
import { appIconPath } from "./resources";
import { ShortcutController } from "./shortcuts";
import { readJsonFile, writeJsonFile } from "./storage";
import { TrayController } from "./tray";
import { DesktopUpdater, writeBridgeStatus } from "./updater";
import { handleWidgetProtocol, registerWidgetScheme } from "./widget-protocol";
import { WindowController } from "./window";

let prefsStore: PrefsStore;
let hostController: HostController;
let updaterController: DesktopUpdater | null = null;
let computerOverlay: ComputerOverlay | null = null;
let captureWindow: CaptureWindow | null = null;
let dictationWindow: DictationWindow | null = null;
let captureShortcutPath = "";
const lifecycle = { quitting: false, quitSettled: false, shuttingDown: false };

const isDev = !app.isPackaged;
const appId = "com.kou.desktop";

// Keep the Windows app identity stable across taskbar, notifications and shortcuts.
app.setName("Kou");
registerWidgetScheme();
if (process.platform === "win32") {
  app.setAppUserModelId(appId);
}

// Tests and isolated runs can point Electron at a throwaway profile directory.
if (process.env.KOU_USER_DATA) app.setPath("userData", process.env.KOU_USER_DATA);

function broadcast(event: MainEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("kou:event", event);
  }
}

const windows = new WindowController({
  state: lifecycle,
  isDev,
  appId,
  getPrefs: () => prefsStore.get(),
  broadcast,
  refreshTray: () => trayController.refresh(),
});

const trayController = new TrayController({
  getLanguage: () => prefsStore.get().language,
  getMainWindow: () => windows.current(),
  showWindow: () => windows.show(),
  broadcast,
  quit: () => {
    lifecycle.quitting = true;
    void shutdownAndQuit();
  },
});

const shortcuts = new ShortcutController({
  openCapture: () => {
    void openCaptureEditor();
  },
  toggleDictation: () => {
    dictationWindow?.toggle();
  },
});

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

/** E2E seam: a fixture PNG replaces the screen capture and opens the editor on boot. */
function fixtureCapture(path: string): CaptureShot {
  const bytes = readFileSync(path);
  const image = nativeImage.createFromBuffer(bytes);
  const { width, height } = image.getSize();
  return { bytes: new Uint8Array(bytes), width, height, mime: "image/png" };
}

async function openCaptureEditor(): Promise<void> {
  if (!captureWindow) return;
  if (captureWindow.focus()) return;
  try {
    await captureWindow.open();
  } catch (error) {
    console.error("[capture] screen capture failed:", error);
  }
}

async function shutdownAndQuit(): Promise<void> {
  if (lifecycle.shuttingDown && !lifecycle.quitSettled) return;
  lifecycle.shuttingDown = true;
  try {
    await hostController.shutdown();
  } finally {
    lifecycle.quitSettled = true;
    app.quit();
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    windows.show();
  });

  app.whenReady().then(async () => {
    handleWidgetProtocol();
    if (process.platform === "win32" && app.isPackaged && process.argv.includes("--create-shortcut")) {
      const shortcut = join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "Kou.lnk");
      shell.writeShortcutLink(shortcut, "create", {
        target: process.execPath,
        cwd: dirname(process.execPath),
        icon: appIconPath(),
        iconIndex: 0,
        appUserModelId: appId,
      });
    }
    const userDataDir = app.getPath("userData");
    windows.setStatePath(join(userDataDir, "window-state.json"));
    prefsStore = new PrefsStore(userDataDir);
    computerOverlay = createComputerOverlay(() =>
      resolveMainLanguage(prefsStore.get().language, app.getLocale()),
    );
    const captureFixture = (process.env.KOU_E2E_CAPTURE ?? "").trim();
    captureWindow = createCaptureWindow({
      isDev,
      rendererUrl: process.env.ELECTRON_RENDERER_URL,
      rendererFile: join(import.meta.dirname, "../renderer/index.html"),
      preloadPath: join(import.meta.dirname, "../preload/index.cjs"),
      iconPath: appIconPath(),
      capture:
        captureFixture !== "" ? async () => fixtureCapture(captureFixture) : captureCursorDisplay,
    });
    dictationWindow = createDictationWindow({
      isDev,
      rendererUrl: process.env.ELECTRON_RENDERER_URL,
      rendererFile: join(import.meta.dirname, "../renderer/index.html"),
      preloadPath: join(import.meta.dirname, "../preload/index.cjs"),
      iconPath: appIconPath(),
    });
    captureShortcutPath = join(userDataDir, "capture-target.json");
    const instances = new InstanceStore(userDataDir);
    const deviceKey = new DeviceKey(userDataDir);
    hostController = new HostController({
      userDataDir,
      appRoot: app.getAppPath(),
      packaged: app.isPackaged,
      enabled: prefsStore.get().hostEnabled,
      onStatus: (status) => broadcast({ type: "host-status", status }),
    });
    const updaterDataDir = hostController.dataPath();
    let hostWasActive = false;
    const updater = new DesktopUpdater({
      version: app.getVersion(),
      userDataDir,
      resourcesDir: app.isPackaged ? process.resourcesPath : null,
      dataDir: updaterDataDir,
      hooks: {
        stopServer: async (rollback) => {
          if (!rollback) {
            const status = hostController.status();
            hostWasActive = status.enabled && (status.state === "running" || status.state === "starting");
          }
          await hostController.stop();
        },
        startServer: async () => {
          if (!hostWasActive) return true;
          const status = await hostController.start();
          return status.state === "running";
        },
        reloadRenderer: () => {
          windows.reload();
        },
      },
      onStatus: (status) => {
        if (updaterDataDir !== null) writeBridgeStatus(updaterDataDir, status);
        broadcast({ type: "update-status", status });
      },
    });
    updaterController = updater;

    registerIpc({
      prefs: prefsStore,
      instances,
      host: hostController,
      updater,
      deviceKey,
      capture: {
        current: () => captureWindow?.current() ?? null,
        retake: () => {
          if (!captureWindow) return Promise.reject(new Error("Capture is unavailable"));
          return captureWindow.retake();
        },
        close: () => captureWindow?.close(),
        rememberTarget: (target) => writeJsonFile(captureShortcutPath, target),
        defaultTarget: () => {
          const stored = readJsonFile<Partial<CaptureTarget>>(captureShortcutPath, {});
          return typeof stored.instanceId === "string" && typeof stored.sessionId === "string"
            ? { instanceId: stored.instanceId, sessionId: stored.sessionId }
            : null;
        },
        openSession: (target) => {
          windows.show();
          broadcast({
            type: "open-session",
            instanceId: target.instanceId,
            sessionId: target.sessionId,
          });
        },
      },
      dictation: {
        owns: (sender) => dictationWindow?.owns(sender) ?? false,
        ready: () => dictationWindow?.ready(),
        report: (phase) => dictationWindow?.report(phase),
        resize: (height) => dictationWindow?.resize(height),
      },
      getWindow: () => windows.current(),
      broadcast,
      showWindow: () => windows.show(),
      setTrayState: (working, unread, attention) => trayController.setState(working, unread, attention),
      setComputerActive: (active) => computerOverlay?.setActive(active),
      onPrefsChanged: (prefs) => {
        applyLoginItem(prefs);
        if (prefs.hostEnabled !== hostController.status().enabled) {
          void hostController.setEnabled(prefs.hostEnabled);
        }
        computerOverlay?.setLanguage(resolveMainLanguage(prefs.language, app.getLocale()));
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
            prefsStore.set({
              dictationShortcut: shortcuts.dictationShortcut ?? DEFAULT_DICTATION_SHORTCUT,
            });
            broadcast({ type: "dictation-shortcut-error", accelerator: wanted });
          }
        }
        trayController.build();
      },
    });

    applyLoginItem(prefsStore.get());
    shortcuts.applyCapture(prefsStore.get().captureShortcut);
    shortcuts.applyDictation(prefsStore.get().dictationShortcut);

    Menu.setApplicationMenu(null);
    windows.create();
    trayController.build();
    if (captureFixture !== "") {
      (globalThis as { __kouOpenCapture?: () => Promise<void> }).__kouOpenCapture =
        openCaptureEditor;
    }

    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      const allowed = new Set(["media", "clipboard-sanitized-write", "notifications", "fullscreen"]);
      callback(allowed.has(permission));
    });

    void hostController.ensureStarted();
    updaterController?.start();
  });

  app.on("before-quit", (event) => {
    lifecycle.quitting = true;
    updaterController?.stop();
    windows.saveBounds();
    shortcuts.unregisterAll();
    captureWindow?.destroy();
    captureWindow = null;
    dictationWindow?.destroy();
    dictationWindow = null;
    computerOverlay?.destroy();
    computerOverlay = null;
    if (lifecycle.quitSettled) return;
    // Owned server process must exit before the app does; the tray path reaches this
    // through shutdownAndQuit already, so avoid starting a second shutdown.
    event.preventDefault();
    void shutdownAndQuit();
  });

  app.on("window-all-closed", () => {
    if (lifecycle.quitting) app.quit();
  });

  app.on("activate", () => {
    windows.show();
  });
}
