import type { DictationCommand, DictationPhase } from "./dictation";
import type { UpdateStatus } from "./update";

export type ThemePref = "system" | "light" | "dark";
export type LanguagePref = "system" | "en" | "es";

export interface Prefs {
  theme: ThemePref;
  language: LanguagePref;
  closeToTray: boolean;
  notifications: boolean;
  startAtLogin: boolean;
  hostEnabled: boolean;
  captureShortcut: string;
  dictationShortcut: string;
}

export interface CaptureShot {
  bytes: Uint8Array;
  width: number;
  height: number;
  mime: string;
}

export interface CaptureTarget {
  instanceId: string;
  sessionId: string;
}

export type InstanceMode = "local" | "remote";

export interface InstanceRecord {
  id: string;
  name: string;
  baseUrl: string;
  mode: InstanceMode;
  createdAt: number;
  lastUsedAt?: number;
}

export interface InstancesState {
  instances: InstanceRecord[];
  activeId: string | null;
}

export interface HostConfig {
  provider: string;
  name?: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  extra?: Record<string, string>;
  connector?: string;
  source?: string;
  sources?: string[];
  fallback?: string;
}

/** A provider with its own key: a hosted one, or an address of any compatible service. */
export interface AddProviderInput {
  kind: string;
  name: string;
  baseUrl: string;
  apiKey: string;
}

export type HostState = "stopped" | "starting" | "running" | "failed" | "unavailable";

export interface HostStatus {
  state: HostState;
  error: string | null;
  serverDir: string | null;
  localUrl: string;
  pairCode: string | null;
  pairExpiresAt: number | null;
  tunnelUrl: string | null;
  ownsProcess: boolean;
  startedAt: number | null;
  restartCount: number;
  enabled: boolean;
  hasConfig: boolean;
}

export interface AppInfo {
  version: string;
  platform: string;
  isPackaged: boolean;
  locale: string;
}

export interface NotifyRequest {
  sessionId?: string;
  title: string;
  body: string;
  instanceId?: string;
}

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

export type MainEvent =
  | { type: "host-status"; status: HostStatus }
  | { type: "prefs"; prefs: Prefs }
  | { type: "open-settings"; section?: string }
  | { type: "open-instance"; instanceId: string }
  | { type: "open-session"; instanceId: string; sessionId: string }
  | { type: "capture-shortcut-error"; accelerator: string }
  | { type: "dictation-shortcut-error"; accelerator: string }
  | { type: "tray-server" }
  | { type: "window-focus" }
  | { type: "window-state"; maximized: boolean }
  | { type: "update-status"; status: UpdateStatus };

export interface AddInstanceInput {
  name: string;
  baseUrl: string;
  mode: InstanceMode;
  token: string;
}

export type McpAccess = {
  readOnly: boolean;
  ask: boolean;
  tools: Record<string, "ask" | "deny">;
};

export type McpAddInput =
  | { name: string; url: string; access?: McpAccess }
  | { name: string; command: string; args: string[]; access?: McpAccess };

export interface KouBridge {
  app: {
    info(): Promise<AppInfo>;
    openExternal(url: string): Promise<void>;
  };
  prefs: {
    get(): Promise<Prefs>;
    set(patch: Partial<Prefs>): Promise<Prefs>;
  };
  window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
  };
  instances: {
    list(): Promise<InstancesState>;
    add(input: AddInstanceInput): Promise<InstanceRecord>;
    update(id: string, patch: { name?: string; baseUrl?: string }): Promise<InstanceRecord>;
    remove(id: string): Promise<void>;
    setActive(id: string | null): Promise<void>;
    reorder(ids: string[]): Promise<void>;
    token(id: string): Promise<string | null>;
  };
  devices: {
    revoke(id: string): Promise<void>;
  };
  host: {
    status(): Promise<HostStatus>;
    start(): Promise<HostStatus>;
    stop(): Promise<HostStatus>;
    restart(): Promise<HostStatus>;
    refresh(): Promise<HostStatus>;
    setEnabled(enabled: boolean): Promise<HostStatus>;
    config(): Promise<HostConfig | null>;
    saveConfig(config: HostConfig): Promise<void>;
    /** Applies it live and returns the id profiles use for it. */
    addProvider(input: AddProviderInput): Promise<string>;
    /** Drops its key or account from this computer. */
    forgetProvider(provider: string): Promise<void>;
    waitForPairCode(timeoutMs?: number): Promise<string | null>;
  };
  mcp: {
    list(): Promise<string[]>;
    add(input: McpAddInput): Promise<boolean>;
    remove(name: string): Promise<boolean>;
    reload(): Promise<void>;
    access(name: string): Promise<McpAccess>;
    setAccess(name: string, access: McpAccess): Promise<boolean>;
  };
  deviceKey: {
    publicKey(): Promise<string>;
    sign(challenge: string): Promise<string>;
  };
  files: {
    openTemp(name: string, bytes: Uint8Array): Promise<string>;
    saveAs(suggestedName: string, bytes: Uint8Array): Promise<boolean>;
  };
  notifications: {
    show(request: NotifyRequest): Promise<boolean>;
    clear(instanceId: string, sessionId: string): Promise<void>;
  };
  tray: {
    setState(working: boolean, unread: number, attention?: number): Promise<void>;
  };
  computer: {
    setActive(active: boolean): Promise<void>;
  };
  capture: {
    /** Takes the screen without this window; the capture goes to `target`. */
    open(target: CaptureTarget): Promise<void>;
    current(): Promise<CaptureShot | null>;
    retake(): Promise<CaptureShot>;
    close(): Promise<void>;
    rememberTarget(target: CaptureTarget): Promise<void>;
    defaultTarget(): Promise<CaptureTarget | null>;
    openSession(target: CaptureTarget): Promise<void>;
  };
  dictation: {
    onCommand(listener: (command: DictationCommand) => void): () => void;
    ready(): Promise<void>;
    report(phase: DictationPhase): Promise<void>;
    resize(height: number): Promise<void>;
  };
  widget: {
    register(id: string, html: string): Promise<void>;
    release(id: string): Promise<void>;
  };
  power: {
    start(): Promise<number>;
    stop(id: number): Promise<void>;
  };
  update: {
    status(): Promise<UpdateStatus>;
    check(): Promise<UpdateStatus>;
    apply(): Promise<UpdateStatus>;
  };
  onEvent(listener: (event: MainEvent) => void): () => void;
}
