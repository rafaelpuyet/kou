import { existsSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";

export function trayResourceDir(): string {
  if (app.isPackaged) return join(process.resourcesPath, "tray");
  return join(app.getAppPath(), "resources", "tray");
}

export function trayIconPath(): string {
  if (app.isPackaged) return join(process.resourcesPath, "tray.ico");
  return join(app.getAppPath(), "resources", "tray.ico");
}

export function appIconPath(): string | undefined {
  const path = join(trayResourceDir(), "perseus.ico");
  return existsSync(path) ? path : undefined;
}
