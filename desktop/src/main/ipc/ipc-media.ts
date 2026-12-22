import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { app, dialog, ipcMain, shell } from "electron";
import { isDictationPhase } from "../../shared/dictation";
import { localizeMainErrorFor } from "../i18n";
import { safeFileName, sanitizeTarget } from "./ipc-support";
import type { IpcContext } from "./ipc-types";

const OPEN_TEMP_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm", ".pdf"]);
const OPEN_TEMP_MAX_BYTES = 100 * 1024 * 1024;

export function registerMediaHandlers(ctx: IpcContext): void {
  const { deps } = ctx;
  const { deviceKey, getWindow } = deps;
  const { trusted } = ctx;

  ipcMain.handle("deviceKey:publicKey", trusted(() => deviceKey.publicKey()));
  ipcMain.handle("deviceKey:sign", trusted((_event, challenge: string) => deviceKey.sign(challenge)));

  ipcMain.handle("files:openTemp", async (_event, name: string, bytes: Uint8Array) => {
    const dir = join(app.getPath("temp"), "kou-media");
    const safe = safeFileName(name);
    const ext = safe.includes(".") ? safe.slice(safe.lastIndexOf(".")).toLowerCase() : "";
    if (!OPEN_TEMP_EXTENSIONS.has(ext)) return "blocked";
    if (bytes.byteLength > OPEN_TEMP_MAX_BYTES) return "too large";
    await mkdir(dir, { recursive: true });
    const target = join(dir, `${Date.now()}-${safe}`);
    await writeFile(target, Buffer.from(bytes));
    return shell.openPath(target);
  });

  ipcMain.handle("files:saveAs", async (_event, suggestedName: string, bytes: Uint8Array) => {
    const win = getWindow();
    const options = { defaultPath: safeFileName(suggestedName) };
    const result = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return false;
    await writeFile(result.filePath, Buffer.from(bytes));
    return true;
  });

  ipcMain.handle("capture:current", () => {
    try {
      return deps.capture.current();
    } catch (error) {
      throw localizeMainErrorFor(deps.prefs.get().language, app.getLocale(), error);
    }
  });
  ipcMain.handle("capture:retake", async () => {
    try {
      return await deps.capture.retake();
    } catch (error) {
      throw localizeMainErrorFor(deps.prefs.get().language, app.getLocale(), error);
    }
  });
  ipcMain.handle("capture:close", () => {
    deps.capture.close();
  });
  ipcMain.handle("capture:rememberTarget", (_event, raw: unknown) => {
    const target = sanitizeTarget(raw);
    if (target) deps.capture.rememberTarget(target);
  });
  ipcMain.handle("capture:defaultTarget", () => deps.capture.defaultTarget());
  ipcMain.handle("capture:openSession", (_event, raw: unknown) => {
    const target = sanitizeTarget(raw);
    if (target) deps.capture.openSession(target);
  });

  ipcMain.handle("dictation:ready", (event) => {
    if (!deps.dictation.owns(event.sender)) return;
    deps.dictation.ready();
  });
  ipcMain.handle("dictation:report", (event, phase: unknown) => {
    if (!deps.dictation.owns(event.sender)) return;
    if (!isDictationPhase(phase)) return;
    return deps.dictation.report(phase);
  });
  ipcMain.handle("dictation:resize", (event, height: unknown) => {
    if (!deps.dictation.owns(event.sender)) return;
    if (typeof height !== "number" || !Number.isFinite(height)) return;
    deps.dictation.resize(height);
  });
}
