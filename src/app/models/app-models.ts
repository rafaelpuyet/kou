import {
  createProvider,
  isKeyedProvider,
  loadProvidersCatalog,
  modelCapabilities,
  resolveModelMetadata,
  splitModelId,
  UNKNOWN_MODEL_CAPABILITIES,
} from "../../llm/provider.js";
import type { ModelCapabilities } from "../../llm/provider.js";
import { withMediaLearning } from "../../llm/media-learning.js";
import {
  forgetProviderCapabilities as deleteProviderCapabilities,
  loadContextWindows,
  loadModelCapabilities,
  saveContextWindow,
  saveModelCapabilities,
} from "./model-capabilities-store.js";
import { hasCredential } from "../../llm/credentials.js";
import { withRequestLimit } from "../../llm/request-size.js";
import { withUsageCapture } from "../../llm/usage.js";
import { processEnv } from "../../env.js";
import {
  normalizeDecisionModel,
  requestDecision,
  type DecisionAnswer,
  type DecisionModel,
  type DecisionRequest,
} from "../../llm/decision-model.js";
import { resolveProviderPlan } from "../../llm/provider-plan.js";
import {
  DEFAULT_MODEL_PROFILE_ID,
  DEFAULT_REASONING,
  findModelProfileId,
  modelProfileNameList,
  modelRefFor,
  normalizeModelProfiles,
  type ModelProfile,
  type ModelProfiles,
  type ResolvedModel,
} from "../../llm/model-profiles.js";
import { normalizeWindow, resolveContextWindow } from "../../session/context-window.js";
import { getSession } from "../../session/index.js";
import { currentRunScope } from "../../tools/run-scope.js";
import { log } from "../../logger.js";
import { NO_MODEL_CONFIGURED } from "../config.js";
import type { AppBase } from "../app-bootstrap.js";

import { ProfileHealth } from "./profile-health.js";
import { streamOnce } from "../../llm/connectors/probe.js";

export type ResolvedRunModel = ResolvedModel & { capabilities: ModelCapabilities };

export function createModelsSubsystem({ config, dataDir }: Pick<AppBase, "config" | "dataDir">) {
  // Named model profiles live in kou.config.json (or the app's Model profiles settings) and keep
  // their object identity so every closure sees live edits without a restart.
  const modelProfiles: ModelProfiles = normalizeModelProfiles(config.modelProfiles);
  const profileNames: string[] = modelProfileNameList(modelProfiles);
  // Global decision model for codemode `classify`: mutated in place so live edits apply.
  const decisionModel: DecisionModel = normalizeDecisionModel(config.decisionModel);

  /** Builds provider options for a canonical `provider/model` reference. Catalog providers resolve
   *  through their providers.json entry; manual endpoints fall back to the runtime endpoint env. */
  const providerOptionsFor = (modelRef: string) => {
    const trimmed = modelRef.trim();
    const { prefix } = splitModelId(trimmed);
    if (prefix !== undefined && isKeyedProvider(prefix)) return { model: trimmed };
    const catalog = loadProvidersCatalog();
    const env = processEnv();
    const envProvider = (env["PROVIDER"] ?? "").trim();
    const envBase = (env["BASE_URL"] ?? "").trim();
    const envKey = (env["API_KEY"] ?? "").trim();
    const entry = prefix !== undefined ? catalog[prefix] : undefined;
    if (prefix !== undefined && envProvider === prefix && (envBase !== "" || envKey !== "")) {
      return {
        name: prefix,
        ...(envBase !== "" ? { baseURL: envBase } : entry?.baseURL.trim() ? { baseURL: entry.baseURL.trim() } : {}),
        ...(envKey !== "" ? { apiKey: envKey } : {}),
        model: trimmed,
      };
    }
    if (prefix !== undefined && entry !== undefined && entry.baseURL.trim() !== "") {
      const entryKey = entry.apiKeyEnv ? (env[entry.apiKeyEnv] ?? "").trim() : "";
      const liveKey = hasCredential(prefix);
      // A lone API_KEY is OpenAI's: any other entry has its own address and must not receive it.
      const manualKey = envKey !== "" && envProvider === "" && (envBase !== "" || prefix === "openai");
      if (entryKey !== "" || liveKey || !manualKey) return { model: trimmed };
    }
    // An endpoint named for one provider does not answer for another that is no longer configured.
    if (prefix !== undefined && entry === undefined && !["", "openai-compatible"].includes(envProvider)) return { model: trimmed };
    if (prefix !== undefined) {
      return {
        name: prefix,
        ...(envBase !== "" ? { baseURL: envBase } : {}),
        ...(envKey !== "" ? { apiKey: envKey } : {}),
        model: trimmed,
      };
    }
    return {
      ...(envProvider !== "" ? { name: envProvider } : {}),
      ...(envBase !== "" ? { baseURL: envBase } : {}),
      ...(envKey !== "" ? { apiKey: envKey } : {}),
      model: trimmed,
    };
  };
  const createProviderFor = (modelRef: string): ReturnType<typeof createProvider> => {
    const provider = createProvider(providerOptionsFor(modelRef));
    return {
      ...provider,
      model: withMediaLearning(
        withUsageCapture(withRequestLimit(provider.model), {
          dataDir,
          provider: provider.provider,
          modelId: provider.modelId,
        }),
        modelRef.trim(),
        {
          capabilitiesFor: (ref) => capabilityCache.get(ref),
          learn: learnCapabilities,
        },
      ),
    };
  };

  const CAPABILITY_FIELDS = ["vision", "audio", "video", "documents"] as const;
  const capabilities: ModelCapabilities = { ...UNKNOWN_MODEL_CAPABILITIES };
  const capabilityCache = new Map<string, ModelCapabilities>();
  let contextWindows = new Map<string, number>();

  const applyCapabilities = (next: ModelCapabilities): void => {
    for (const field of CAPABILITY_FIELDS) {
      if (next[field] === undefined) delete capabilities[field];
      else capabilities[field] = next[field];
    }
  };

  /** Records modalities confirmed or rejected by the provider during a real call. */
  const learnCapabilities = (ref: string, patch: ModelCapabilities): void => {
    const key = ref.trim();
    if (key === "") return;
    const current = capabilityCache.get(key) ?? UNKNOWN_MODEL_CAPABILITIES;
    const next: ModelCapabilities = { ...current };
    let changed = false;
    for (const field of CAPABILITY_FIELDS) {
      const value = patch[field];
      if (value === undefined || next[field] === value) continue;
      next[field] = value;
      changed = true;
    }
    if (!changed) return;
    capabilityCache.set(key, next);
    try {
      saveModelCapabilities(dataDir, key, patch, "learned");
    } catch (err) {
      log.warn(
        `[model] could not persist learned capabilities for ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    applyDefaultCapabilities();
  };

  const modelRefError = (modelRef: string): string | undefined => {
    const ref = modelRef.trim();
    if (ref === "") return NO_MODEL_CONFIGURED;
    try {
      const plan = resolveProviderPlan(providerOptionsFor(ref));
      if (plan.baseURL.trim() === "" && plan.kind !== "openai") {
        return `No provider endpoint configured for model "${ref}"`;
      }
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  const capabilityRefs = (): Set<string> => {
    const ids = new Set<string>();
    for (const profile of Object.values(modelProfiles)) {
      const primary = modelRefFor(profile.primary);
      if (primary !== "" && modelRefError(primary) === undefined) ids.add(primary);
      if (profile.fallback !== null) {
        const fallback = modelRefFor(profile.fallback);
        if (fallback !== "" && modelRefError(fallback) === undefined) ids.add(fallback);
      }
    }
    return ids;
  };

  const applyDefaultCapabilities = (): void => {
    const chosen = resolveModel();
    applyCapabilities(chosen.capabilities ?? UNKNOWN_MODEL_CAPABILITIES);
  };

  const forgetProviderCapabilities = (provider: string): void => {
    const name = provider.trim();
    if (name === "") return;
    const prefix = `${name}/`;
    try {
      deleteProviderCapabilities(dataDir, name);
    } catch (err) {
      log.warn(
        `[model] could not forget capabilities for ${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    for (const known of [capabilityCache, contextWindows]) {
      for (const ref of [...known.keys()]) if (ref.startsWith(prefix)) known.delete(ref);
    }
    applyDefaultCapabilities();
  };

  /** Asks the catalog about targets it was never asked about and persists what it publishes. */
  const refreshCapabilities = async (): Promise<void> => {
    const pending = [...capabilityRefs()].filter((id) => !capabilityCache.has(id) || !contextWindows.has(id));
    await Promise.all(pending.map(async (id) => {
      const published = await resolveModelMetadata(providerOptionsFor(id));
      if (published === undefined) return;
      const current = capabilityCache.get(id) ?? UNKNOWN_MODEL_CAPABILITIES;
      const patch: ModelCapabilities = {};
      for (const [field, value] of Object.entries(modelCapabilities(published) ?? {})) {
        if (current[field as keyof ModelCapabilities] === undefined) patch[field as keyof ModelCapabilities] = value;
      }
      const context = normalizeWindow(published.context) ?? 0;
      contextWindows.set(id, context);
      if (Object.keys(patch).length > 0) capabilityCache.set(id, { ...current, ...patch });
      try {
        saveContextWindow(dataDir, id, context);
        saveModelCapabilities(dataDir, id, patch, "catalog");
      } catch (err) {
        log.warn(
          `[model] could not persist metadata for ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }));
    applyDefaultCapabilities();
  };

  const replaceModelProfiles = async (next: ModelProfiles): Promise<void> => {
    const targets = (profile: ModelProfile) => [profile.primary, profile.fallback].map((target) => target && modelRefFor(target)).join();
    const retargeted = Object.values(modelProfiles)
      .filter(({ id }) => next[id] !== undefined && targets(next[id]) !== targets(modelProfiles[id]!))
      .map(({ id }) => id);
    for (const key of Object.keys(modelProfiles)) {
      if (!Object.hasOwn(next, key)) health.forget(key);
      delete modelProfiles[key];
    }
    for (const [id, profile] of Object.entries(next)) modelProfiles[id] = profile;
    profileNames.splice(0, profileNames.length, ...modelProfileNameList(modelProfiles));
    for (const id of retargeted) health.reconfigured(id);
    await refreshCapabilities();
  };

  const replaceDecisionModel = (next: DecisionModel): void => {
    const normalized = normalizeDecisionModel(next);
    decisionModel.provider = normalized.provider;
    decisionModel.model = normalized.model;
  };

  const classify = (
    request: DecisionRequest,
    signal?: AbortSignal,
  ): Promise<DecisionAnswer> =>
    requestDecision(decisionModel, request, signal === undefined ? {} : { signal });

  const unknownProfile = (wanted: string): ResolvedRunModel => ({
    profile: wanted,
    profileName: wanted,
    model: "",
    fallback: "",
    reasoning: DEFAULT_REASONING,
    fallbackReasoning: DEFAULT_REASONING,
    contextWindowOverride: null,
    fallbackContextWindowOverride: null,
    modelError: `unknown model profile "${wanted}" (configured: ${profileNames.join(", ") || "none"})`,
    capabilities: { ...UNKNOWN_MODEL_CAPABILITIES },
  });

  /** `kou.config.json`, then what is published for the model, then a value older versions saved in the profile. */
  const windowFor = (ref: string, target: ModelProfile["fallback"]): number => resolveContextWindow({
    model: ref, contextWindow: config.contextWindow ?? (contextWindows.get(ref) || target?.contextWindow),
  });

  /** Resolves the profile for one run: explicit profile/name > the chat session's profile > default. */
  const resolveModel = (
    ctx: { sessionId?: string; profile?: string } = {},
  ): ResolvedRunModel => {
    const explicit = (ctx.profile ?? "").trim();
    let wantedId: string | undefined;
    if (explicit !== "") {
      wantedId = findModelProfileId(modelProfiles, explicit);
      if (wantedId === undefined) return unknownProfile(explicit);
    } else if (ctx.sessionId !== undefined && ctx.sessionId !== "") {
      const saved = (getSession(dataDir, ctx.sessionId)?.modelProfile ?? "").trim();
      if (saved !== "") {
        wantedId = findModelProfileId(modelProfiles, saved);
        if (wantedId === undefined) return unknownProfile(saved);
      }
    }
    const profile = modelProfiles[wantedId ?? DEFAULT_MODEL_PROFILE_ID] ?? modelProfiles[DEFAULT_MODEL_PROFILE_ID]!;
    const primaryRef = modelRefFor(profile.primary);
    let modelError: string | undefined;
    if (profile.primary.provider === "" && profile.primary.model === "") {
      modelError = NO_MODEL_CONFIGURED;
    } else if (profile.primary.provider === "") {
      modelError = `Model profile "${profile.name}" has no provider`;
    } else if (profile.primary.model === "") {
      modelError = `Model profile "${profile.name}" has no model`;
    } else {
      modelError = modelRefError(primaryRef);
    }
    const fallbackRefRaw = profile.fallback === null ? "" : modelRefFor(profile.fallback);
    const fallbackRef = fallbackRefRaw !== "" && fallbackRefRaw !== primaryRef ? fallbackRefRaw : "";
    return {
      profile: profile.id,
      observe: (execute, signal, session) => health.run(profile.id, execute, currentRunScope()?.chatSessionId ?? session ?? ctx.sessionId, signal),
      profileName: profile.name,
      model: primaryRef,
      fallback: fallbackRef,
      reasoning: profile.primary.reasoning,
      fallbackReasoning: profile.fallback?.reasoning ?? profile.primary.reasoning,
      contextWindowOverride: windowFor(primaryRef, profile.primary),
      fallbackContextWindowOverride: windowFor(fallbackRef, profile.fallback),
      ...(modelError !== undefined ? { modelError } : {}),
      capabilities:
        modelError !== undefined
          ? { ...UNKNOWN_MODEL_CAPABILITIES }
          : { ...(capabilityCache.get(primaryRef) ?? UNKNOWN_MODEL_CAPABILITIES) },
    };
  };
  const modelForProfile = (profile?: string): ResolvedRunModel =>
    resolveModel(profile !== undefined && profile !== "" ? { profile } : {});

  const health = new ProfileHealth(dataDir, async (profile, signal) => {
    if (!Object.hasOwn(modelProfiles, profile)) {
      health.forget(profile);
      return false;
    }
    const chosen = modelForProfile(profile);
    for (const ref of [chosen.model, chosen.fallback]) {
      if (!ref || signal.aborted) continue;
      if ((await streamOnce(createProviderFor(ref).model, signal)).ok) return true;
    }
    return false;
  });

  const answerModel = () => {
    const chosen = resolveModel();
    return chosen.modelError === undefined ? createProviderFor(chosen.model).model : undefined;
  };

  const initialize = async (): Promise<void> => {
    try {
      const stored = loadModelCapabilities(dataDir);
      capabilityCache.clear();
      for (const [ref, caps] of stored) capabilityCache.set(ref, caps);
      contextWindows = loadContextWindows(dataDir);
    } catch (err) {
      log.warn(
        `[model] could not load stored capabilities: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const chosen = resolveModel();
    applyCapabilities(chosen.capabilities ?? UNKNOWN_MODEL_CAPABILITIES);
    void refreshCapabilities().then(
      () => {
        applyDefaultCapabilities();
        log.info(
          `[model] capabilities: vision=${capabilities.vision ?? "unknown"} audio=${capabilities.audio ?? "unknown"} video=${capabilities.video ?? "unknown"} documents=${capabilities.documents ?? "unknown"}`,
        );
      },
      (err: unknown) => {
        log.warn(
          `[model] could not refresh capabilities: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
  };

  return {
    health,
    createProviderFor,
    resolveModel,
    modelForProfile,
    modelProfiles,
    profileNames,
    capabilities,
    learnCapabilities,
    forgetProviderCapabilities,
    refreshCapabilities,
    replaceModelProfiles,
    decisionModel,
    replaceDecisionModel,
    classify,
    initialize,
    resolveProfileId: (input: string): string | undefined => findModelProfileId(modelProfiles, input),
    modelRefError,
    answerModel,
  };
}

export type ModelsSubsystem = ReturnType<typeof createModelsSubsystem>;
