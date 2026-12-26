import type { BrowserWindow, WebContents, WebFrameMain } from "electron";
import type {
  CaptureShot,
  CaptureTarget,
  MainEvent,
  Prefs,
} from "../../shared/types";
import type { DictationPhase } from "../../shared/dictation";
import type { DeviceKey } from "../device-key";
import type { HostController } from "../host";
import type { InstanceStore } from "../instances";
import type { McpManager } from "../mcp";
import type { PrefsStore } from "../prefs";
import type { DesktopUpdater } from "../updater";

export interface CaptureIpc {
  open(target: CaptureTarget): Promise<void>;
  current(): CaptureShot | null;
  retake(): Promise<CaptureShot>;
  close(): void;
  rememberTarget(target: CaptureTarget): void;
  defaultTarget(): CaptureTarget | null;
  openSession(target: CaptureTarget): void;
}

export interface DictationIpc {
  owns(sender: WebContents): boolean;
  ready(): void;
  report(phase: DictationPhase): Promise<void> | void;
  resize(height: number): void;
}

export interface IpcDeps {
  prefs: PrefsStore;
  instances: InstanceStore;
  host: HostController;
  updater: DesktopUpdater;
  deviceKey: DeviceKey;
  capture: CaptureIpc;
  dictation: DictationIpc;
  getWindow: () => BrowserWindow | null;
  broadcast: (event: MainEvent) => void;
  showWindow: () => void;
  setTrayState: (working: boolean, unread: number, attention: number) => void;
  setComputerActive: (active: boolean) => void;
  onPrefsChanged: (prefs: Prefs) => void;
}

export type IpcEvent = { sender: WebContents; senderFrame?: WebFrameMain | null };

export interface IpcContext {
  deps: IpcDeps;
  mcp: McpManager;
  isTrusted(event: IpcEvent): boolean;
  trusted<A extends unknown[], R>(
    handler: (event: IpcEvent, ...args: A) => R,
  ): (event: IpcEvent, ...args: A) => R;
  confirmMcp(event: IpcEvent, message: string, detail: string): Promise<boolean>;
}
