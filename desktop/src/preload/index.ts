import { contextBridge, ipcRenderer } from "electron";
import type { DictationCommand, DictationPhase } from "../shared/dictation";
import type {
  AddInstanceInput,
  CaptureTarget,
  HostConfig,
  KouBridge,
  MainEvent,
  McpAccess,
  McpAddInput,
  NotifyRequest,
  Prefs,
} from "../shared/types";

type Unsubscribe = () => void;

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>;

const bridge: KouBridge = {
  app: {
    info: () => invoke("app:info"),
    openExternal: (url) => invoke("app:openExternal", url),
  },
  prefs: {
    get: () => invoke("prefs:get"),
    set: (patch: Partial<Prefs>) => invoke("prefs:set", patch),
  },
  window: {
    minimize: () => invoke("window:minimize"),
    toggleMaximize: () => invoke("window:toggleMaximize"),
    close: () => invoke("window:close"),
    isMaximized: () => invoke("window:isMaximized"),
  },
  instances: {
    list: () => invoke("instances:list"),
    add: (input: AddInstanceInput) => invoke("instances:add", input),
    update: (id, patch) => invoke("instances:update", id, patch),
    remove: (id) => invoke("instances:remove", id),
    setActive: (id) => invoke("instances:setActive", id),
    reorder: (ids) => invoke("instances:reorder", ids),
    token: (id) => invoke("instances:token", id),
  },
  devices: {
    revoke: (id: string) => invoke("devices:revoke", id),
  },
  host: {
    status: () => invoke("host:status"),
    start: () => invoke("host:start"),
    stop: () => invoke("host:stop"),
    restart: () => invoke("host:restart"),
    refresh: () => invoke("host:refresh"),
    setEnabled: (enabled) => invoke("host:setEnabled", enabled),
    providers: () => invoke("host:providers"),
    switchProvider: (next, current) => invoke("host:switchProvider", next, current),
    config: () => invoke("host:config"),
    saveConfig: (config: HostConfig) => invoke("host:saveConfig", config),
    removeProvider: (slot) => invoke("host:removeProvider", slot),
    clearActiveProvider: () => invoke("host:clearActiveProvider"),
    waitForPairCode: (timeoutMs) => invoke("host:waitForPairCode", timeoutMs),
  },
  mcp: {
    list: () => invoke("mcp:list"),
    add: (input: McpAddInput) => invoke("mcp:add", input),
    remove: (name: string) => invoke("mcp:remove", name),
    reload: () => invoke("mcp:reload"),
    access: (name: string) => invoke("mcp:access", name),
    setAccess: (name: string, access: McpAccess) => invoke("mcp:setAccess", name, access),
  },
  deviceKey: {
    publicKey: () => invoke("deviceKey:publicKey"),
    sign: (challenge) => invoke("deviceKey:sign", challenge),
  },
  files: {
    openTemp: (name, bytes) => invoke("files:openTemp", name, bytes),
    saveAs: (suggestedName, bytes) => invoke("files:saveAs", suggestedName, bytes),
  },
  notifications: {
    show: (request: NotifyRequest) => invoke("notifications:show", request),
    clear: (instanceId, sessionId) => invoke("notifications:clear", instanceId, sessionId),
  },
  tray: {
    setState: (working, unread, attention = 0) =>
      invoke("tray:setState", working, unread, attention),
  },
  computer: {
    setActive: (active) => invoke("computer:setActive", active),
  },
  capture: {
    open: (target: CaptureTarget) => invoke("capture:open", target),
    current: () => invoke("capture:current"),
    retake: () => invoke("capture:retake"),
    close: () => invoke("capture:close"),
    rememberTarget: (target: CaptureTarget) => invoke("capture:rememberTarget", target),
    defaultTarget: () => invoke("capture:defaultTarget"),
    openSession: (target: CaptureTarget) => invoke("capture:openSession", target),
  },
  dictation: {
    onCommand: (listener: (command: DictationCommand) => void): Unsubscribe => {
      const handler = (_event: unknown, command: DictationCommand) => listener(command);
      ipcRenderer.on("kou:dictation", handler);
      return () => {
        ipcRenderer.removeListener("kou:dictation", handler);
      };
    },
    ready: () => invoke("dictation:ready"),
    report: (phase: DictationPhase) => invoke("dictation:report", phase),
    resize: (height: number) => invoke("dictation:resize", height),
  },
  widget: {
    register: (id, html) => invoke("widget:register", id, html),
    release: (id) => invoke("widget:release", id),
  },
  power: {
    start: () => invoke("power:start"),
    stop: (id) => invoke("power:stop", id),
  },
  update: {
    status: () => invoke("update:status"),
    check: () => invoke("update:check"),
    apply: () => invoke("update:apply"),
  },
  onEvent: (listener: (event: MainEvent) => void): Unsubscribe => {
    const handler = (_event: unknown, payload: MainEvent) => listener(payload);
    ipcRenderer.on("kou:event", handler);
    return () => {
      ipcRenderer.removeListener("kou:event", handler);
    };
  },
};

contextBridge.exposeInMainWorld("kou", bridge);
