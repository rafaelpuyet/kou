import { HOSTED_BASE_URLS } from "../../../../shared/providers";
import type { HostConfig, HostStatus, KouBridge } from "../../../../shared/types";
import type { KouApi } from "../../api/client";

export const DEFAULT_HOST_CONFIG: HostConfig = {
  provider: "oc-go",
  baseUrl: HOSTED_BASE_URLS["oc-go"] ?? "",
  model: "",
  apiKey: "",
};

export type Step = "remote" | "local" | "providers" | "sync" | "models" | "manual" | "test" | "talk" | "session";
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
