// Named model profiles: each one pairs an inference provider and model for the primary
// target and an optional fallback target. The first profile (id `default`) always exists and
// is used by sessions that do not pick another one. Agents pick profiles by name, never by
// model id.
import { randomBytes } from "node:crypto";

export const DEFAULT_MODEL_PROFILE_ID = "default";
export const DEFAULT_PROFILE_NAME = "Default";
export const DEFAULT_REASONING = "provider-default";

export const REASONING_LEVELS: Record<string, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  none: "none",
  off: "none",
  default: "provider-default",
  "provider-default": "provider-default",
  minimal: "minimal",
  xhigh: "xhigh",
  max: "max",
};

/** Levels a model can publish, from less to more. */
export const MODEL_REASONING_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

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

export type ModelProfiles = Record<string, ModelProfile>;

/** A model profile resolved for one run: always a concrete profile (the default one when none
 *  was requested). `model` and `fallback` are canonical `provider/model` references. */
export interface ResolvedModel {
  observe?: import("./fallback.js").ModelObserver;
  profile: string;
  profileName: string;
  model: string;
  fallback: string;
  reasoning: string;
  fallbackReasoning: string;
  contextWindowOverride: number | null;
  fallbackContextWindowOverride: number | null;
  modelError?: string;
}

/** Window of the target that answers: the fallback has its own. */
export function windowOf(chosen: ResolvedModel, model: string): number | undefined {
  return (model === chosen.model ? chosen.contextWindowOverride : chosen.fallbackContextWindowOverride) ?? undefined;
}

const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isValidModelProfileId(id: string): boolean {
  return PROFILE_ID_RE.test(id);
}

export function normalizeReasoning(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_REASONING;
  return REASONING_LEVELS[value.trim().toLowerCase()] ?? DEFAULT_REASONING;
}

export function emptyTarget(): ModelTarget {
  return { provider: "", model: "", reasoning: DEFAULT_REASONING, contextWindow: null };
}

export function normalizeTarget(raw: unknown): ModelTarget {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyTarget();
  const record = raw as Record<string, unknown>;
  const provider = typeof record["provider"] === "string" ? record["provider"].trim() : "";
  let model = typeof record["model"] === "string" ? record["model"].trim() : "";
  if (provider !== "" && model.startsWith(`${provider}/`) && model.length > provider.length + 1) {
    model = model.slice(provider.length + 1);
  }
  const contextRaw = record["contextWindow"];
  const contextWindow =
    typeof contextRaw === "number" && Number.isInteger(contextRaw) && contextRaw > 0 ? contextRaw : null;
  return {
    provider,
    model,
    reasoning: normalizeReasoning(record["reasoning"]),
    contextWindow,
  };
}

function normalizeFallback(raw: unknown): ModelTarget | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const target = normalizeTarget({ model: raw });
    return target.model === "" ? null : target;
  }
  const target = normalizeTarget(raw);
  return target.provider === "" && target.model === "" ? null : target;
}

/** Normalized profiles keyed by stable id. The default profile is always present. */
export function normalizeModelProfiles(raw: unknown): ModelProfiles {
  const out: ModelProfiles = {};
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [rawId, value] of Object.entries(raw as Record<string, unknown>)) {
      const id = rawId.trim();
      if (!isValidModelProfileId(id)) continue;
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      // Legacy shape (name -> { model, fallback }) is tolerated so an unmigrated file still boots.
      const legacyPrimary =
        record["primary"] === undefined && typeof record["model"] === "string"
          ? { model: record["model"] }
          : undefined;
      const primary = normalizeTarget(record["primary"] ?? legacyPrimary);
      const fallback =
        record["fallback"] === undefined || record["fallback"] === null
          ? null
          : typeof record["fallback"] === "string"
            ? normalizeFallback(record["fallback"])
            : normalizeFallback(record["fallback"]);
      const rawName = typeof record["name"] === "string" ? record["name"].trim() : "";
      out[id] = {
        id,
        name: rawName !== "" ? rawName : id === DEFAULT_MODEL_PROFILE_ID ? DEFAULT_PROFILE_NAME : id,
        primary,
        fallback,
      };
    }
  }
  if (out[DEFAULT_MODEL_PROFILE_ID] === undefined) {
    out[DEFAULT_MODEL_PROFILE_ID] = {
      id: DEFAULT_MODEL_PROFILE_ID,
      name: DEFAULT_PROFILE_NAME,
      primary: emptyTarget(),
      fallback: null,
    };
  }
  return out;
}

/** Canonical model reference handed to the provider layer: `provider/model`. */
export function modelRefFor(target: Pick<ModelTarget, "provider" | "model">): string {
  const provider = target.provider.trim();
  const model = target.model.trim();
  if (model === "") return "";
  if (provider === "") return model;
  return model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
}

export function modelProfilesToConfig(profiles: ModelProfiles): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const profile of Object.values(profiles)) {
    out[profile.id] = {
      name: profile.name,
      primary: profile.primary,
      fallback: profile.fallback,
    };
  }
  return out;
}

export function modelProfilesSnapshot(profiles: ModelProfiles): ModelProfile[] {
  return Object.values(profiles).sort((a, b) => {
    if (a.id === DEFAULT_MODEL_PROFILE_ID) return -1;
    if (b.id === DEFAULT_MODEL_PROFILE_ID) return 1;
    return a.name.localeCompare(b.name);
  });
}

/** Resolves an id or display name to a profile id. */
export function findModelProfileId(profiles: ModelProfiles, input: string): string | undefined {
  const wanted = input.trim();
  if (wanted === "") return undefined;
  if (profiles[wanted] !== undefined) return wanted;
  const lower = wanted.toLowerCase();
  for (const profile of Object.values(profiles)) {
    if (profile.name.toLowerCase() === lower) return profile.id;
  }
  return undefined;
}

export function newModelProfileId(existing: ModelProfiles): string {
  for (;;) {
    const id = `p_${randomBytes(4).toString("hex")}`;
    if (existing[id] === undefined) return id;
  }
}

export interface ParsedModelProfiles {
  profiles: ModelProfiles;
  removed: string[];
}

/** Validates a full replacement from the app: every profile needs a name, a primary
 *  provider+model, unique names, and the default profile must stay. */
export async function parseModelProfilesPatch(
  body: unknown,
  current: ModelProfiles,
  inUse?: (id: string) => boolean | Promise<boolean>,
): Promise<ParsedModelProfiles> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("Expected a JSON object");
  }
  const list = (body as Record<string, unknown>)["profiles"];
  if (!Array.isArray(list)) throw new Error("profiles must be an array");
  const next: ModelProfiles = {};
  const names = new Set<string>();
  for (const [index, raw] of list.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`profile at position ${index + 1} must be an object`);
    }
    const record = raw as Record<string, unknown>;
    const rawName = typeof record["name"] === "string" ? record["name"].trim() : "";
    if (rawName === "") throw new Error(`profile at position ${index + 1} needs a name`);
    if (rawName.length > 64) throw new Error(`profile name "${rawName}" exceeds 64 characters`);
    const nameKey = rawName.toLowerCase();
    if (names.has(nameKey)) throw new Error(`duplicate model profile name "${rawName}"`);
    names.add(nameKey);

    const rawId = typeof record["id"] === "string" ? record["id"].trim() : "";
    let id: string;
    if (rawId === "") id = newModelProfileId({ ...current, ...next });
    else {
      if (!isValidModelProfileId(rawId)) {
        throw new Error(
          `profile id "${rawId}" is invalid: use 1-64 letters, digits, "_" or "-" and start with a letter or digit`,
        );
      }
      id = rawId;
    }
    if (next[id] !== undefined) throw new Error(`duplicate model profile id "${id}"`);

    const primary = normalizeTarget(record["primary"]);
    const primaryRaw = record["primary"];
    if (typeof primaryRaw !== "object" || primaryRaw === null || Array.isArray(primaryRaw)) {
      throw new Error(`profile "${rawName}" needs a primary provider and model`);
    }
    if (primary.provider === "") throw new Error(`profile "${rawName}" needs a primary provider`);
    if (primary.model === "") throw new Error(`profile "${rawName}" needs a primary model`);

    let fallback: ModelTarget | null = null;
    const fallbackRaw = record["fallback"];
    if (fallbackRaw !== undefined && fallbackRaw !== null) {
      if (typeof fallbackRaw !== "object" || Array.isArray(fallbackRaw)) {
        throw new Error(`fallback for profile "${rawName}" must be an object or null`);
      }
      const fb = fallbackRaw as Record<string, unknown>;
      const hasModel = typeof fb["model"] === "string" && fb["model"].trim() !== "";
      const hasProvider = typeof fb["provider"] === "string" && fb["provider"].trim() !== "";
      if (hasModel || hasProvider) {
        fallback = normalizeTarget(fb);
        if (fallback.provider === "") throw new Error(`fallback for profile "${rawName}" needs a provider`);
        if (fallback.model === "") throw new Error(`fallback for profile "${rawName}" needs a model`);
        if (modelRefFor(fallback) === modelRefFor(primary)) fallback = null;
      }
    }
    next[id] = { id, name: rawName, primary, fallback };
  }
  if (next[DEFAULT_MODEL_PROFILE_ID] === undefined) {
    throw new Error("the default model profile cannot be removed");
  }
  const removed = Object.keys(current).filter((id) => next[id] === undefined);
  if (removed.length === 1 && removed[0] === DEFAULT_MODEL_PROFILE_ID) {
    throw new Error("the default model profile cannot be removed");
  }
  for (const id of removed) {
    if (inUse !== undefined && (await inUse(id))) {
      const name = current[id]?.name ?? id;
      throw new Error(`model profile "${name}" is in use by a session or routine`);
    }
  }
  return { profiles: next, removed };
}

/** List of display names, default first. Used where the agent or the UI picks by name. */
export function modelProfileNameList(profiles: ModelProfiles): string[] {
  return modelProfilesSnapshot(profiles).map((profile) => profile.name);
}
