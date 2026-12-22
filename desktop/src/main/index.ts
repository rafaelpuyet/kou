// Stable entry: owns what Electron allows only once per process and keeps running across updates.
// Everything else lives in runtime.ts, which an applied update replaces in place. Nothing with a
// value may be imported from the rest of src/main: a shared chunk would survive the replacement.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, protocol, type BrowserWindow } from "electron";
import type { Runtime, RuntimeModule, RuntimeShell } from "./runtime-contract";

// Keep the Windows app identity stable across taskbar, notifications and shortcuts.
app.setName("Kou");
protocol.registerSchemesAsPrivileged([
  {
    scheme: "kou-widget",
    privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
  },
]);
if (process.platform === "win32") app.setAppUserModelId("com.kou.desktop");

// Tests and isolated runs can point Electron at a throwaway profile directory.
if (process.env.KOU_USER_DATA) app.setPath("userData", process.env.KOU_USER_DATA);

const lifecycle = { quitting: false };
let quitSettled = false;
let shuttingDown = false;
let loaded: RuntimeModule;
let retired: RuntimeModule | null = null;
let runtime: Runtime | null = null;
let mainWindow: BrowserWindow | null = null;
let loads = 0;

async function importRuntime(): Promise<RuntimeModule> {
  const url = pathToFileURL(join(import.meta.dirname, "runtime.js"));
  // A fresh URL per load: the module cache would return the previous build.
  url.search = String(loads++);
  const module = (await import(/* @vite-ignore */ url.href)) as RuntimeModule;
  if (typeof module.startRuntime !== "function") throw new Error("The app runtime is not valid.");
  return module;
}

const shell: RuntimeShell = {
  lifecycle,
  quit: () => {
    lifecycle.quitting = true;
    void shutdownAndQuit();
  },
  current: () => {
    if (!runtime) throw new Error("The app is still starting.");
    return runtime;
  },
  replace: async () => {
    if (lifecycle.quitting) throw new Error("The app is closing.");
    const next = await importRuntime();
    mainWindow = await shell.current().release();
    retired = loaded;
    runtime = await next.startRuntime(shell, { window: mainWindow });
    loaded = next;
  },
  restore: async (updater) => {
    if (retired === null || lifecycle.quitting) return;
    if (loaded !== retired) mainWindow = await shell.current().release();
    loaded = retired;
    retired = null;
    runtime = await loaded.startRuntime(shell, { window: mainWindow, updater });
    runtime.resume(false);
  },
  commit: () => {
    retired = null;
    shell.current().resume(true);
  },
};

async function shutdownAndQuit(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await runtime?.release();
  } finally {
    quitSettled = true;
    app.quit();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => runtime?.showWindow());
  app.on("activate", () => runtime?.showWindow());
  app.on("window-all-closed", () => {
    if (lifecycle.quitting) app.quit();
  });
  app.on("before-quit", (event) => {
    lifecycle.quitting = true;
    if (quitSettled) return;
    // The owned server process must exit before the app does.
    event.preventDefault();
    void shutdownAndQuit();
  });
  void app.whenReady().then(async () => {
    loaded = await importRuntime();
    runtime = await loaded.startRuntime(shell, { window: null });
    runtime.resume(false);
  });
}
