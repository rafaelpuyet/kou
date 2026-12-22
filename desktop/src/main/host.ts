// biome-ignore-all lint/correctness/noUnusedPrivateClassMembers: host helpers operate on controller state through HostRuntime.
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import type {
  HostConfig,
  HostState,
  HostStatus,
  ProviderSummary,
} from "../shared/types";
import { loadHostConfig, type HostConfigRuntime } from "./host-config";
import {
  childEnvironment as buildChildEnvironment,
  findServerDir as findHostServerDir,
  resolveDataDir,
  resolveLaunch as resolveHostLaunch,
} from "./host-env";
import {
  hostArmRestart,
  hostBeginMonitor,
  hostCancelRestart,
  hostCheckHealth,
  hostDiscardOwned,
  hostKillTree,
  hostReleaseOwnership,
  hostScheduleRestart,
  hostStopMonitor,
} from "./host-monitor";
import {
  hostEnsureStarted,
  hostFailStartup,
  hostLaunch,
  hostOnChildExit,
  hostRefresh,
  hostRestart,
  hostShutdown,
  hostStart,
  hostStop,
} from "./host-process";
import type { HostRuntime, Launch, Supervisor } from "./host-runtime";
import {
  hostClearActiveProvider,
  hostDataPath,
  hostGetConfig,
  hostHealthy,
  hostMcpDataDir,
  hostNotify,
  hostOnOutput,
  hostProviders,
  hostReadFiles,
  hostRemember,
  hostRemoveProvider,
  hostSaveConfig,
  hostSetEnabled,
  hostSetState,
  hostStatus,
  hostSwitchProvider,
  hostWaitForPairCode,
} from "./host-state";

export { LOCAL_SERVER_URL } from "./host-config";

function rt(host: HostController): HostRuntime {
  return host as unknown as HostRuntime;
}

export class HostController {
  private readonly userDataDir: string;
  private readonly appRoot: string;
  private readonly packaged: boolean;
  private readonly emitStatus: (status: HostStatus) => void;
  private readonly configPath: string;

  private state: HostState = "stopped";
  private error: string | null = null;
  private enabled: boolean;
  private serverDir: string | null = null;
  private pairCode: string | null = null;
  private pairExpiresAt: number | null = null;
  private tunnelUrl: string | null = null;
  private child: ChildProcess | null = null;
  private ownsProcess = false;
  private startedAt: number | null = null;
  private run = 0;
  private starting: Promise<void> | null = null;
  private killing: Promise<void> | null = null;
  private lastLines: string[] = [];
  private supervised = false;
  private healthTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private supervisor: Supervisor = { failures: 0, attempt: 0, restarts: 0 };
  private savedProviders: HostConfig[] = [];
  private config: HostConfig | null = null;
  private quitting = false;

  constructor(options: {
    userDataDir: string;
    appRoot: string;
    packaged: boolean;
    enabled: boolean;
    onStatus: (status: HostStatus) => void;
  }) {
    this.userDataDir = options.userDataDir;
    this.appRoot = options.appRoot;
    this.packaged = options.packaged;
    this.enabled = options.enabled;
    this.emitStatus = options.onStatus;
    this.configPath = join(options.userDataDir, "host-config.json");
    this.config = loadHostConfig(this as unknown as HostConfigRuntime);
  }

  status(): HostStatus {
    return hostStatus(rt(this));
  }

  getConfig(): HostConfig | null {
    return hostGetConfig(rt(this));
  }

  dataPath(): string | null {
    return hostDataPath(rt(this));
  }

  mcpDataDir(): string | null {
    return hostMcpDataDir(rt(this));
  }

  private notify(): void {
    hostNotify(rt(this));
  }

  private setState(state: HostState, error: string | null): void {
    hostSetState(rt(this), state, error);
  }

  private dataDir(serverDir: string): string {
    return resolveDataDir(rt(this), serverDir);
  }

  private findServerDir(): string | null {
    return findHostServerDir(rt(this));
  }

  private resolveLaunch(serverDir: string | null): Launch | null {
    return resolveHostLaunch(rt(this), serverDir);
  }

  private childEnvironment(): NodeJS.ProcessEnv {
    return buildChildEnvironment(rt(this));
  }

  async healthy(): Promise<boolean> {
    return hostHealthy();
  }

  private readFiles(): void {
    hostReadFiles(rt(this));
  }

  private remember(line: string): void {
    hostRemember(rt(this), line);
  }

  private onOutput(line: string): void {
    hostOnOutput(rt(this), line);
  }

  async waitForPairCode(timeoutMs = 20_000): Promise<string | null> {
    return hostWaitForPairCode(rt(this), timeoutMs);
  }

  async setEnabled(enabled: boolean): Promise<HostStatus> {
    return hostSetEnabled(rt(this), enabled);
  }

  providers(): ProviderSummary[] {
    return hostProviders(rt(this));
  }

  async switchProvider(
    next: HostConfig | number,
    current: Pick<HostConfig, "model" | "fallback">,
  ): Promise<ProviderSummary> {
    return hostSwitchProvider(rt(this), next, current);
  }

  async saveConfig(config: HostConfig): Promise<void> {
    return hostSaveConfig(rt(this), config);
  }

  /** Removes a saved provider from kou: its connector files are not touched. */
  async removeProvider(slot: number): Promise<void> {
    return hostRemoveProvider(rt(this), slot);
  }

  /** Leaves the local server with no provider configured; another one is not picked automatically. */
  async clearActiveProvider(): Promise<void> {
    return hostClearActiveProvider(rt(this));
  }

  async start(): Promise<HostStatus> {
    return hostStart(rt(this));
  }

  private async launch(manual: boolean): Promise<void> {
    return hostLaunch(rt(this), manual);
  }

  private failStartup(manual: boolean, code: string): void {
    hostFailStartup(rt(this), manual, code);
  }

  private async onChildExit(
    child: ChildProcess,
    token: number,
    code: number | null,
  ): Promise<void> {
    return hostOnChildExit(rt(this), child, token, code);
  }

  private scheduleRestart(code: string): void {
    hostScheduleRestart(rt(this), code);
  }

  private armRestart(delay: number): void {
    hostArmRestart(rt(this), delay);
  }

  private cancelRestart(): void {
    hostCancelRestart(rt(this));
  }

  private beginMonitor(token: number): void {
    hostBeginMonitor(rt(this), token);
  }

  private stopMonitor(): void {
    hostStopMonitor(rt(this));
  }

  private async checkHealth(token: number): Promise<void> {
    return hostCheckHealth(rt(this), token);
  }

  private releaseOwnership(): void {
    hostReleaseOwnership(rt(this));
  }

  private async discardOwned(): Promise<void> {
    return hostDiscardOwned(rt(this));
  }

  async restart(): Promise<HostStatus> {
    return hostRestart(rt(this));
  }

  async stop(): Promise<HostStatus> {
    return hostStop(rt(this));
  }

  async refresh(): Promise<HostStatus> {
    return hostRefresh(rt(this));
  }

  private async killTree(child: ChildProcess): Promise<void> {
    return hostKillTree(child);
  }

  async ensureStarted(): Promise<void> {
    return hostEnsureStarted(rt(this));
  }

  async shutdown(): Promise<void> {
    return hostShutdown(rt(this));
  }
}
