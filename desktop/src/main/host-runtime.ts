import type { ChildProcess } from "node:child_process";
import type {
  HostConfig,
  HostState,
  HostStatus,
  ProviderSummary,
} from "../shared/types";

export interface Launch {
  executable: string;
  args: string[];
  cwd: string;
}

export interface Supervisor {
  failures: number;
  attempt: number;
  restarts: number;
}

export interface HostRuntime {
  readonly userDataDir: string;
  readonly appRoot: string;
  readonly packaged: boolean;
  readonly emitStatus: (status: HostStatus) => void;
  readonly configPath: string;
  state: HostState;
  error: string | null;
  enabled: boolean;
  serverDir: string | null;
  pairCode: string | null;
  pairExpiresAt: number | null;
  tunnelUrl: string | null;
  child: ChildProcess | null;
  ownsProcess: boolean;
  startedAt: number | null;
  run: number;
  starting: Promise<void> | null;
  killing: Promise<void> | null;
  lastLines: string[];
  supervised: boolean;
  healthTimer: NodeJS.Timeout | null;
  restartTimer: NodeJS.Timeout | null;
  checking: boolean;
  supervisor: Supervisor;
  savedProviders: HostConfig[];
  config: HostConfig | null;
  quitting: boolean;
  status(): HostStatus;
  getConfig(): HostConfig | null;
  dataPath(): string | null;
  mcpDataDir(): string | null;
  notify(): void;
  setState(state: HostState, error: string | null): void;
  dataDir(serverDir: string): string;
  findServerDir(): string | null;
  resolveLaunch(serverDir: string | null): Launch | null;
  childEnvironment(): NodeJS.ProcessEnv;
  healthy(): Promise<boolean>;
  readFiles(): void;
  remember(line: string): void;
  onOutput(line: string): void;
  waitForPairCode(timeoutMs?: number): Promise<string | null>;
  setEnabled(enabled: boolean): Promise<HostStatus>;
  providers(): ProviderSummary[];
  switchProvider(
    next: HostConfig | number,
    current: Pick<HostConfig, "model" | "fallback">,
  ): Promise<ProviderSummary>;
  saveConfig(config: HostConfig): Promise<void>;
  removeProvider(slot: number): Promise<void>;
  clearActiveProvider(): Promise<void>;
  start(): Promise<HostStatus>;
  launch(manual: boolean): Promise<void>;
  failStartup(manual: boolean, code: string): void;
  onChildExit(child: ChildProcess, token: number, code: number | null): Promise<void>;
  scheduleRestart(code: string): void;
  armRestart(delay: number): void;
  cancelRestart(): void;
  beginMonitor(token: number): void;
  stopMonitor(): void;
  checkHealth(token: number): Promise<void>;
  releaseOwnership(): void;
  discardOwned(): Promise<void>;
  restart(): Promise<HostStatus>;
  stop(): Promise<HostStatus>;
  refresh(): Promise<HostStatus>;
  killTree(child: ChildProcess): Promise<void>;
  ensureStarted(): Promise<void>;
  shutdown(): Promise<void>;
}
