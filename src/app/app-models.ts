import {
  createProvider,
  loadProvidersCatalog,
  NO_MODEL_CAPABILITIES,
  resolveModelCapabilities,
  splitModelId,
} from "../llm/provider.js";
import type { ModelCapabilities } from "../llm/provider.js";
import { hasCredential } from "../llm/credentials.js";
import { withUsageCapture } from "../llm/usage.js";
import { processEnv } from "../env.js";
import { resolveProviderPlan } from "../llm/provider-plan.js";
import {
  DEFAULT_MODEL_PROFILE_ID,
  DEFAULT_REASONING,
  findModelProfileId,
  modelProfileNameList,
  modelRefFor,
  normalizeModelProfiles,
  type ModelProfiles,
  type ResolvedModel,
} from "../llm/model-profiles.js";
import { getSession } from "../session/index.js";
import { log } from "../logger.js";
import { NO_MODEL_CONFIGURED, safeLane } from "./config.js";
import type { AppBase } from "./app-bootstrap.js";

import { ProfileHealth } from "./profile-health.js";
import { streamOnce } from "../llm/connectors/probe.js";

export type ResolvedRunModel = ResolvedModel & { capabilities: ModelCapabilities };

export function createModelsSubsystem({ config, dataDir }: Pick<AppBase, "config" | "dataDir">) {
  // Named model profiles live in kou.config.json (or the app's Model profiles settings) and keep
  // their object identity so every closure sees live edits without a restart.
  const modelProfiles: ModelProfiles = normalizeModelProfiles(config.modelProfiles);
  const profileNames: string[] = modelProfileNameList(modelProfiles);

  /** Builds provider options for a canonical `provider/model` reference. Catalog providers resolve
   *  through their providers.json entry; manual endpoints fall back to the runtime endpoint env. */
  const providerOptionsFor = (modelRef: string) => {
    const trimmed = modelRef.trim();
    const { prefix } = splitModelId(trimmed);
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
      const manualKey = envKey !== "" && (envProvider === "" || envProvider === prefix);
      if (entryKey !== "" || liveKey || !manualKey) return { model: trimmed };
    }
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
      model: withUsageCapture(provider.model, {
        dataDir,
        provider: provider.provider,
        modelId: provider.modelId,
      }),
    };
  };

  const capabilities: ModelCapabilities = { ...NO_MODEL_CAPABILITIES };
  const capabilityCache = new Map<string, ModelCapabilities>();
  let capabilityEpoch = 0;

  const applyCapabilities = (next: ModelCapabilities): void => {
    capabilities.vision = next.vision;
    capabilities.audio = next.audio;
    capabilities.video = next.video;
    if (next.documents === true) capabilities.documents = true;
    else delete capabilities.documents;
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
    applyCapabilities({ ...(chosen.capabilities ?? NO_MODEL_CAPABILITIES) });
  };

  const invalidateCapabilities = (): void => {
    capabilityEpoch += 1;
    capabilityCache.clear();
    applyCapabilities(NO_MODEL_CAPABILITIES);
  };

  /** Resolves capabilities for every configured profile target; a newer refresh discards older results. */
  const refreshCapabilities = (): Promise<void> => {
    const epoch = ++capabilityEpoch;
    const ids = capabilityRefs();
    const pending = [...ids].filter((id) => !capabilityCache.has(id));
    return Promise.all(
      pending.map(async (id) => [id, await resolveModelCapabilities(providerOptionsFor(id))] as const),
    ).then((resolved) => {
      if (epoch !== capabilityEpoch) return;
      for (const [id, caps] of resolved) capabilityCache.set(id, caps);
      for (const key of [...capabilityCache.keys()]) if (!ids.has(key)) capabilityCache.delete(key);
      applyDefaultCapabilities();
    });
  };

  const replaceModelProfiles = async (next: ModelProfiles): Promise<void> => {
    for (const key of Object.keys(modelProfiles)) {
      if (!Object.hasOwn(next, key)) health.forget(key);
      delete modelProfiles[key];
    }
    for (const [id, profile] of Object.entries(next)) modelProfiles[id] = profile;
    profileNames.splice(0, profileNames.length, ...modelProfileNameList(modelProfiles));
    await refreshCapabilities();
  };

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
    capabilities: { ...NO_MODEL_CAPABILITIES },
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
      observe: (execute, signal, session) => health.run(profile.id, execute, session ?? ctx.sessionId, signal),
      profileName: profile.name,
      model: primaryRef,
      fallback: fallbackRef,
      reasoning: profile.primary.reasoning,
      fallbackReasoning: profile.fallback?.reasoning ?? profile.primary.reasoning,
      contextWindowOverride: profile.primary.contextWindow,
      fallbackContextWindowOverride: profile.fallback?.contextWindow ?? null,
      ...(modelError !== undefined ? { modelError } : {}),
      capabilities:
        modelError !== undefined
          ? { ...NO_MODEL_CAPABILITIES }
          : { ...(capabilityCache.get(primaryRef) ?? NO_MODEL_CAPABILITIES) },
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

  let answerModel: ReturnType<typeof createProvider>["model"] | null = null;

  const initialize = async (): Promise<void> => {
    const chosen = resolveModel();
    answerModel =
      chosen.modelError === undefined && chosen.model !== ""
        ? safeLane("answer", () => createProviderFor(chosen.model).model)
        : null;
    void refreshCapabilities().then(
      () => {
        log.info(
          `[model] capabilities: vision=${capabilities.vision} audio=${capabilities.audio} video=${capabilities.video} documents=${capabilities.documents === true}`,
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
    invalidateCapabilities,
    refreshCapabilities,
    replaceModelProfiles,
    initialize,
    resolveProfileId: (input: string): string | undefined => findModelProfileId(modelProfiles, input),
    modelRefError,
    get answerModel() {
      return answerModel;
    },
  };
}

export type ModelsSubsystem = ReturnType<typeof createModelsSubsystem>;
