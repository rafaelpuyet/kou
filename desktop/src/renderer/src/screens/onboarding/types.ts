import { PAY_PER_USE_PROVIDER } from "../../components/screens/helpers";
import type { ProviderSummary, HostConfig, HostStatus, KouBridge } from "../../../../shared/types";
import type { KouApi } from "../../api/client";

export const DEFAULT_HOST_CONFIG: HostConfig = {
  provider: "oc-go",
  baseUrl: "https://opencode.ai/zen/go/v1",
  model: "",
  apiKey: "",
};

/** The fixed address of each hosted provider offered by hand. */
export const HOSTED_BASE_URLS: Record<string, string> = {
  "oc-go": DEFAULT_HOST_CONFIG.baseUrl,
  [PAY_PER_USE_PROVIDER]: "https://opencode.ai/inference/openai/v1",
};

export type Step = "remote" | "local" | "providers" | "sync" | "models" | "manual" | "voice" | "memory" | "session";
export type LocalPhase = "starting" | "waitingCode" | "pairing";
export type ManualFrom = "providers" | "models" | "sync";

export interface PendingSession {
  api: KouApi;
  token: string;
  baseUrl: string;
  instanceName: string;
  mode: "local" | "remote";
}

export interface LocalContext {
  api: KouApi;
  token: string;
  localUrl: string;
  instanceName: string;
}

export interface SyncResult {
  sourceId: string;
  label: string;
  provider: string;
  ok: boolean;
  reason: string | null;
}

export async function waitForHostRunning(host: KouBridge["host"], timeoutMs = 65000): Promise<HostStatus> {
  const deadline = Date.now() + timeoutMs;
  let status = await host.status();
  while (Date.now() < deadline) {
    if (status.state === "running" || status.state === "failed" || status.state === "unavailable") {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    status = await host.status();
    if (status.state === "stopped" || status.state === "starting") {
      status = await host.refresh();
    }
  }
  return status;
}

export interface ProviderSetup {
  api: KouApi;
  current: ProviderSummary;
  saved: (ProviderSummary & { slot: number })[];
  finish: (changed: boolean) => void;
}

