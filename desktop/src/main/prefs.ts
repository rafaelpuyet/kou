import { join } from "node:path";
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_DICTATION_SHORTCUT } from "../shared/shortcut";
import type { Prefs } from "../shared/types";
import { readJsonFile, writeJsonFile } from "./storage";

const defaults: Prefs = {
  theme: "system",
  language: "system",
  closeToTray: true,
  notifications: true,
  startAtLogin: true,
  hostEnabled: true,
  captureShortcut: DEFAULT_CAPTURE_SHORTCUT,
  dictationShortcut: DEFAULT_DICTATION_SHORTCUT,
};

export class PrefsStore {
  private current: Prefs;

  constructor(userDataDir: string) {
    this.path = join(userDataDir, "prefs.json");
    this.current = { ...defaults, ...readJsonFile<Partial<Prefs>>(this.path, {}) };
  }

  private readonly path: string;

  get(): Prefs {
    return { ...this.current };
  }

  set(patch: Partial<Prefs>): Prefs {
    this.current = { ...this.current, ...patch };
    writeJsonFile(this.path, this.current);
    return this.get();
  }
}
