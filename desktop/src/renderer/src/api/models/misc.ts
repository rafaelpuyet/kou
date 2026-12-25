import type { UpdateState, UpdateStatus } from "../../../../shared/update";
import { asObject, list, str, toEpoch } from "./parse";
import type { Json } from "./parse";

export interface PairResult {
  token: string;
  deviceName: string;
  instanceName: string;
}

export type PermissionRuleState = "auto" | "ask" | "deny";

export interface PermissionTool {
  name: string;
  actions: string[];
  default: PermissionRuleState;
  rules: Record<string, PermissionRuleState>;
}

export interface PermissionsSnapshot {
  tools: PermissionTool[];
  exec: { ask: string[]; deny: string[] };
}

export type PermissionToolPatch =
  | "ask"
  | "deny"
  | Record<string, PermissionRuleState>
  | null;

export interface PermissionsPatch {
  tools?: Record<string, PermissionToolPatch>;
  exec?: { ask?: string[]; deny?: string[] };
}

export interface ModelTarget {
  provider: string;
  model: string;
  reasoning: string;
  contextWindow: number | null;
}

export interface ModelProfile {
  id: string;
  name: string;
  primary: ModelTarget;
  fallback: ModelTarget | null;
}

export type ModelProfilePatch = Omit<ModelProfile, "id"> & { id?: string };

export interface ModelProfilesSnapshot {
  profiles: ModelProfile[];
}

export interface DecisionModel {
  provider: string;
  model: string;
}

export function parseDecisionModel(raw: unknown): DecisionModel {
  const entry = asObject(raw);
  return {
    provider: str(entry.provider).trim(),
    model: str(entry.model).trim(),
  };
}

function parseModelTarget(raw: unknown): ModelTarget {
  const entry = asObject(raw);
  const contextRaw = entry.contextWindow;
  return {
    provider: str(entry.provider).trim(),
    model: str(entry.model).trim(),
    reasoning: str(entry.reasoning).trim() || "provider-default",
    contextWindow:
      typeof contextRaw === "number" && Number.isInteger(contextRaw) && contextRaw > 0
        ? contextRaw
        : null,
  };
}

export function parsePairResult(raw: unknown, fallbackName: string): PairResult {
  const json = asObject(raw);
  const device = asObject(json.device);
  const name = str(json.name, str(json.serverName, "Kou")).trim() || "Kou";
  return {
    token: str(json.token),
    deviceName: str(device.name, fallbackName),
    instanceName: name,
  };
}

export function permissionState(raw: unknown): PermissionRuleState | null {
  return raw === "auto" || raw === "ask" || raw === "deny" ? raw : null;
}

export function parsePermissionsSnapshot(raw: unknown): PermissionsSnapshot {
  const json = asObject(raw);
  const exec = asObject(json.exec);
  const tools = list(json.tools)
    .map((item) => {
      const entry = asObject(item);
      const name = str(entry.name).trim();
      if (name === "") return null;
      const rules: Record<string, PermissionRuleState> = {};
      for (const [key, value] of Object.entries(asObject(entry.rules))) {
        const state = permissionState(value);
        if (state !== null && key.trim() !== "") rules[key] = state;
      }
      return {
        name,
        actions: list(entry.actions).filter((action): action is string => typeof action === "string"),
        default: permissionState(entry.default) ?? "auto",
        rules,
      } satisfies PermissionTool;
    })
    .filter((item): item is PermissionTool => item !== null);
  return {
    tools,
    exec: {
      ask: list(exec.ask).filter((item): item is string => typeof item === "string"),
      deny: list(exec.deny).filter((item): item is string => typeof item === "string"),
    },
  };
}

export function parseModelProfilesSnapshot(raw: unknown): ModelProfilesSnapshot {
  const json = asObject(raw);
  return {
    profiles: list(json.profiles)
      .map((item) => {
        const entry = asObject(item);
        const id = str(entry.id).trim();
        const name = str(entry.name).trim();
        if (id === "" || name === "") return null;
        const primary = parseModelTarget(entry.primary);
        const fallbackRaw = entry.fallback;
        const fallback =
          fallbackRaw && typeof fallbackRaw === "object" && !Array.isArray(fallbackRaw)
            ? parseModelTarget(fallbackRaw)
            : null;
        return {
          id,
          name,
          primary,
          fallback: fallback && (fallback.provider !== "" || fallback.model !== "") ? fallback : null,
        } satisfies ModelProfile;
      })
      .filter((item): item is ModelProfile => item !== null),
  };
}

export interface TunnelStatus {
  available: boolean;
  enabled: boolean;
  url: string | null;
  code: string | null;
  expiresAt: number | null;
}

export function parseTunnelStatus(raw: unknown): TunnelStatus {
  const json = asObject(raw);
  const expiresRaw = json.expiresAt;
  return {
    available: json.available === true,
    enabled: json.enabled === true,
    url: typeof json.url === "string" && json.url.trim() ? json.url.trim() : null,
    code: typeof json.code === "string" && json.code.trim() ? json.code.trim() : null,
    expiresAt:
      typeof expiresRaw === "number" && Number.isFinite(expiresRaw)
        ? expiresRaw
        : typeof expiresRaw === "string" && expiresRaw
          ? toEpoch(expiresRaw) || null
          : null,
  };
}

export function parseUpdateStatus(raw: unknown): UpdateStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const json = raw as Json;
  if (!("current" in json) && !("available" in json) && !("state" in json)) return null;
  const stateRaw = str(json.state);
  const state: UpdateState =
    stateRaw === "downloading" ||
    stateRaw === "ready" ||
    stateRaw === "applying" ||
    stateRaw === "failed"
      ? stateRaw
      : "idle";
  const notes = str(json.notes);
  const error = str(json.error);
  const checkedAt = str(json.checkedAt);
  return {
    current: str(json.current),
    latest: typeof json.latest === "string" ? json.latest : null,
    available: json.available === true,
    canUpdate: json.canUpdate === true,
    state,
    ...(notes ? { notes } : {}),
    ...(error ? { error } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
}
