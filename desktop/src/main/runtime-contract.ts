import type { BrowserWindow } from "electron";

/** The entry of the running process calls the runtime of a newer build through these types:
 *  only add optional members, and never rename or remove one. */
export interface RuntimeShell {
  lifecycle: { quitting: boolean };
  quit: () => void;
  current: () => Runtime;
  /** Imports the installed runtime and hands it the window; the previous one stays recoverable. */
  replace: () => Promise<void>;
  /** Starts the runtime that `replace` retired again, if it retired one. */
  restore: (updater: unknown) => Promise<void>;
  /** Accepts the replaced runtime and reloads the window. */
  commit: () => void;
}

export interface RuntimeHandover {
  window: BrowserWindow | null;
  /** Updater that keeps running after a failed replacement, with its error and cached feed. */
  updater?: unknown;
}

export interface Runtime {
  showWindow: () => void;
  startServer: () => Promise<boolean>;
  stopServer: () => Promise<void>;
  /** Starts the periodic work that waits while an update is still being applied. */
  resume: (reload: boolean) => void;
  /** Stops the owned server and disposes everything except the main window, which it returns. */
  release: () => Promise<BrowserWindow | null>;
}

export interface RuntimeModule {
  startRuntime: (shell: RuntimeShell, handover: RuntimeHandover) => Runtime | Promise<Runtime>;
}
