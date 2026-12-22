import { join } from "node:path";
import type {
  HostConfig,
  HostState,
  HostStatus,
  ProviderSummary,
} from "../shared/types";
import {
  LOCAL_SERVER_URL,
  POLL_STEP_MS,
  currentPairCodeFromDb,
  isDir,
  matchPairLine,
  normalizeHostConfig,
  persistHostConfig,
  readJson,
  tunnelUrlFrom,
} from "./host-config";
import type { HostRuntime } from "./host-runtime";

export function hostStatus(host: HostRuntime): HostStatus {
  return {
    state: host.state,
    error: host.error,
    serverDir: host.serverDir,
    localUrl: LOCAL_SERVER_URL,
    pairCode: host.pairCode,
    pairExpiresAt: host.pairExpiresAt,
    tunnelUrl: host.tunnelUrl,
    ownsProcess: host.ownsProcess,
    startedAt: host.startedAt,
    restartCount: host.supervisor.restarts,
    enabled: host.enabled,
    hasConfig: host.config !== null,
  };
}

export function hostGetConfig(host: HostRuntime): HostConfig | null {
  return host.config ? { ...host.config } : null;
}

export function hostDataPath(host: HostRuntime): string | null {
  const serverDir = host.serverDir ?? host.findServerDir();
  return serverDir ? host.dataDir(serverDir) : null;
}

export function hostMcpDataDir(host: HostRuntime): string | null {
  if (!host.ownsProcess && (host.state === "running" || host.state === "starting")) return null;
  const serverDir = host.serverDir ?? host.findServerDir();
  if (!serverDir) return null;
  const dir = host.dataDir(serverDir);
  return isDir(dir) ? dir : null;
}

export function hostNotify(host: HostRuntime): void {
  host.emitStatus(host.status());
}

export function hostSetState(host: HostRuntime, state: HostState, error: string | null): void {
  host.state = state;
  host.error = error;
  host.notify();
}

export async function hostHealthy(): Promise<boolean> {
  const controller = new AbortController();
  // Local ONNX inference blocks briefly between yields; give a busy server time to answer.
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${LOCAL_SERVER_URL}/health`, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function hostReadFiles(host: HostRuntime): void {
  const dir = host.serverDir;
  if (!dir) return;
  const dataDir = host.dataDir(dir);
  const fromDb = currentPairCodeFromDb(dataDir, Date.now());
  if (fromDb) {
    host.pairCode = fromDb.code;
    host.pairExpiresAt = fromDb.expiresAt;
  }
  host.tunnelUrl = tunnelUrlFrom(
    readJson(join(dataDir, "push", "opentunnel", "default", "tunnel.json")),
  );
}

export function hostRemember(host: HostRuntime, line: string): void {
  const clean = line.trim();
  if (!clean) return;
  host.lastLines.push(clean.length > 400 ? clean.slice(0, 400) : clean);
  if (host.lastLines.length > 8) host.lastLines.shift();
}

export function hostOnOutput(host: HostRuntime, line: string): void {
  host.remember(line);
  if (!line.includes("Pair phone")) return;
  const code = matchPairLine(line);
  if (!code) return;
  host.pairCode = code;
  host.pairExpiresAt = Date.now() + 10 * 60_000;
  host.notify();
}

export async function hostWaitForPairCode(
  host: HostRuntime,
  timeoutMs = 20_000,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (host.pairCode && (host.pairExpiresAt === null || host.pairExpiresAt > Date.now())) {
      return host.pairCode;
    }
    if (Date.now() >= deadline) return null;
    host.readFiles();
    const valid =
      host.pairCode && (host.pairExpiresAt === null || host.pairExpiresAt > Date.now());
    if (valid) return host.pairCode;
    await new Promise((done) => setTimeout(done, POLL_STEP_MS));
  }
}

export async function hostSetEnabled(host: HostRuntime, enabled: boolean): Promise<HostStatus> {
  host.enabled = enabled;
  host.notify();
  if (!enabled) {
    await host.stop();
    return host.status();
  }
  if (host.config) await host.start();
  return host.status();
}

export function hostProviders(host: HostRuntime): ProviderSummary[] {
  return host.savedProviders.map(({ provider, name, model, baseUrl, fallback }) => ({
    provider, name, model, baseUrl, fallback,
  }));
}

export async function hostSwitchProvider(
  host: HostRuntime,
  next: HostConfig | number,
  current: Pick<HostConfig, "model" | "fallback">,
): Promise<ProviderSummary> {
  const rawChosen = typeof next === "number" ? host.savedProviders[next] : next;
  if (!host.config || !rawChosen) throw new Error("Local provider unavailable");
  const chosen = normalizeHostConfig(rawChosen);
  const previous = normalizeHostConfig({
    ...host.config,
    model: current.model || host.config.model,
    fallback: current.fallback,
  });
  const saved = host.savedProviders;
  host.savedProviders = [
    previous,
    ...saved
      .map(normalizeHostConfig)
      .filter((_, index) => (typeof next === "number" ? index !== next : true)),
  ];
  try {
    host.config = chosen;
    persistHostConfig(host, chosen);
    host.notify();
    if (!host.enabled) throw new Error("Local server is disabled");
    if (host.ownsProcess && (host.state === "running" || host.state === "starting")) {
      await host.restart();
    } else if (host.state === "running") {
      throw new Error("Local server is managed outside Kou");
    } else {
      if (host.state === "starting") await host.stop();
      await host.start();
    }
    if (host.state !== "running") throw new Error("Provider startup failed");
  } catch (error) {
    host.savedProviders = saved;
    host.config = previous;
    persistHostConfig(host, previous);
    try {
      if (host.enabled) {
        if (host.ownsProcess && (host.state === "running" || host.state === "starting")) {
          await host.restart();
        } else if (host.state !== "running") {
          if (host.state === "starting") await host.stop();
          await host.start();
        }
      }
    } catch {
      // Keep the original failure.
    }
    throw error;
  }
  const { provider, name, model, baseUrl, fallback } = chosen;
  return { provider, name, model, baseUrl, fallback };
}

export async function hostSaveConfig(host: HostRuntime, config: HostConfig): Promise<void> {
  host.config = normalizeHostConfig(config);
  persistHostConfig(host, host.config);
  host.notify();
  if (!host.enabled || !host.ownsProcess) return;
  if (host.state !== "running" && host.state !== "starting") return;
  await host.restart();
}

/** Removes a saved provider from kou: its connector files are not touched. */
export async function hostRemoveProvider(host: HostRuntime, slot: number): Promise<void> {
  if (!Number.isInteger(slot) || slot < 0 || slot >= host.savedProviders.length) {
    throw new Error("Local provider unavailable");
  }
  host.savedProviders = host.savedProviders.filter((_, index) => index !== slot);
  if (host.config) persistHostConfig(host, host.config);
  host.notify();
}

/** Leaves the local server with no provider configured; another one is not picked automatically. */
export async function hostClearActiveProvider(host: HostRuntime): Promise<void> {
  host.config = normalizeHostConfig({ provider: "", baseUrl: "", model: "", apiKey: "" });
  persistHostConfig(host, host.config);
  host.notify();
  if (!host.enabled || !host.ownsProcess) return;
  if (host.state !== "running" && host.state !== "starting") return;
  await host.restart();
}
