// One-time migration from the old global model/provider configuration and its runtime choice
// files into the named model profiles. Runs before schema parsing and rewrites kou.config.json
// atomically after keeping a `.bak` copy; a config already in the new shape is left alone.
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomicSync } from "../atomic.js";
import { processEnv } from "../env.js";
import { log } from "../logger.js";
import { splitModelId } from "../llm/provider-catalog.js";
import { loadProvidersCatalog } from "../llm/provider-catalog.js";
import {
  DEFAULT_MODEL_PROFILE_ID,
  DEFAULT_PROFILE_NAME,
  DEFAULT_REASONING,
  modelProfilesToConfig,
  normalizeModelProfiles,
  normalizeReasoning,
  type ModelProfile,
  type ModelProfiles,
  type ModelTarget,
} from "../llm/model-profiles.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readJsonObject(path: string): JsonRecord {
  try {
    if (!existsSync(path)) return {};
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isOldProfileEntry(value: unknown): boolean {
  return isRecord(value) && typeof value["model"] === "string" && value["primary"] === undefined;
}

/** True when the raw config still carries the old global model/provider keys or old profiles. */
export function needsModelProfileMigration(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  for (const key of ["model", "provider", "profile", "profiles"]) {
    if (Object.hasOwn(raw, key)) return true;
  }
  const profiles = raw["modelProfiles"];
  if (isRecord(profiles)) {
    for (const value of Object.values(profiles)) {
      if (isOldProfileEntry(value)) return true;
    }
  }
  return false;
}

function targetFrom(
  modelString: string,
  providerDefault: string,
  reasoning: string,
  contextWindow: number | null,
): ModelTarget {
  const model = modelString.trim();
  if (model === "") return { provider: "", model: "", reasoning, contextWindow };
  const { prefix, id } = splitModelId(model);
  if (prefix !== undefined && id !== "" && loadProvidersCatalog()[prefix] !== undefined) {
    return { provider: prefix, model: id, reasoning, contextWindow };
  }
  const provider = providerDefault.trim();
  let modelId = model;
  if (provider !== "" && modelId.startsWith(`${provider}/`) && modelId.length > provider.length + 1) {
    modelId = modelId.slice(provider.length + 1);
  }
  return { provider, model: modelId, reasoning, contextWindow };
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

export function migrateLegacyModelConfig(cwd: string, raw: JsonRecord, configPath: string): JsonRecord {
  const env = processEnv();
  const rawDataDir = text(raw["dataDir"]) || "./data";
  const dataDir = resolve(cwd, rawDataDir);
  const modelFile = readJsonObject(join(dataDir, "model.json"));
  const providerFile = readJsonObject(join(dataDir, "provider.json"));
  const fallbackFile = readJsonObject(join(dataDir, "fallback.json"));
  const tuningFile = readJsonObject(join(dataDir, "tuning.json"));

  const rawProvider = isRecord(raw["provider"]) ? raw["provider"] : {};
  const envProvider = text(env["PROVIDER"]);
  const envBaseURL = text(env["BASE_URL"]);
  const envApiKey = text(env["API_KEY"]);
  const envBareKeyProvider = envProvider === "" && envBaseURL === "" && envApiKey !== "" ? "openai" : "";
  const legacyProviderName =
    text(providerFile["name"]) ||
    (providerFile["cleared"] === true ? "" : envProvider || envBareKeyProvider || text(rawProvider["name"]));
  const legacyModel = text(modelFile["model"]) || text(env["MODEL"]) || text(raw["model"]);
  const legacyReasoning = normalizeReasoning(modelFile["reasoning"] ?? DEFAULT_REASONING);
  const savedFallback = typeof fallbackFile["model"] === "string" ? text(fallbackFile["model"]) : null;
  const legacyFallback = savedFallback !== null ? savedFallback : text(env["FALLBACK_MODEL"]);
  const fallbackReasoning = normalizeReasoning(fallbackFile["reasoning"] ?? DEFAULT_REASONING);
  const primaryWindow = positiveInt(tuningFile["contextWindow"]);
  const fallbackWindow = positiveInt(fallbackFile["contextWindow"]);

  const oldRaw = isRecord(raw["modelProfiles"]) ? raw["modelProfiles"] : {};
  const oldProfiles: Record<string, { model: string; fallback: string }> = {};
  for (const [key, value] of Object.entries(oldRaw)) {
    if (!isOldProfileEntry(value)) continue;
    const entry = value as JsonRecord;
    oldProfiles[key] = { model: text(entry["model"]), fallback: text(entry["fallback"]) };
  }

  const profiles: ModelProfiles = {};
  const oldDefault = oldProfiles[DEFAULT_MODEL_PROFILE_ID];
  const defaultPrimaryModel = legacyModel !== "" ? legacyModel : (oldDefault?.model ?? "");
  const defaultFallbackModel = legacyFallback !== "" ? legacyFallback : (oldDefault?.fallback ?? "");
  const defaultPrimary = targetFrom(defaultPrimaryModel, legacyProviderName, legacyReasoning, primaryWindow);
  let defaultFallback: ModelTarget | null = targetFrom(defaultFallbackModel, legacyProviderName, fallbackReasoning, fallbackWindow);
  if (defaultFallback.model === "" || defaultFallback.model === defaultPrimary.model && defaultFallback.provider === defaultPrimary.provider) {
    defaultFallback = null;
  }
  profiles[DEFAULT_MODEL_PROFILE_ID] = {
    id: DEFAULT_MODEL_PROFILE_ID,
    name: DEFAULT_PROFILE_NAME,
    primary: defaultPrimary,
    fallback: defaultFallback,
  };

  for (const [name, entry] of Object.entries(oldProfiles)) {
    const key = name.trim();
    if (key === DEFAULT_MODEL_PROFILE_ID) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key)) continue;
    if (entry.model === "") continue;
    const primary = targetFrom(entry.model, legacyProviderName, DEFAULT_REASONING, null);
    const fallbackModel = entry.fallback !== "" ? entry.fallback : legacyFallback;
    let fallback: ModelTarget | null = targetFrom(fallbackModel, legacyProviderName, fallbackReasoning, null);
    if (
      fallback.model === "" ||
      (fallback.model === primary.model && fallback.provider === primary.provider)
    ) {
      fallback = null;
    }
    const profile: ModelProfile = { id: key, name: key, primary, fallback };
    profiles[key] = profile;
  }

  const next: JsonRecord = { ...raw };
  delete next["model"];
  delete next["provider"];
  delete next["profile"];
  delete next["profiles"];
  next["modelProfiles"] = modelProfilesToConfig(normalizeModelProfiles(profiles));
  try {
    if (existsSync(configPath)) copyFileSync(configPath, `${configPath}.bak`);
    writeFileAtomicSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
    log.info(`[config] migrated model configuration to named profiles in ${configPath}`);
  } catch (err) {
    log.warn(
      `[config] could not persist model profile migration (${err instanceof Error ? err.message : String(err)}); using it in memory`,
    );
  }
  return next;
}
