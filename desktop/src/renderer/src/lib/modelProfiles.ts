import type { ModelProfile, ModelProfilePatch, ModelTarget } from "../api/models";

export interface ModelProfilesApi {
  modelProfiles(): Promise<ModelProfile[] | null>;
  setModelProfiles(profiles: ModelProfilePatch[]): Promise<ModelProfile[]>;
}

export interface DefaultProfilePatch {
  provider: string;
  model: string;
  fallback?: string;
  reasoning?: string;
  fallbackReasoning?: string;
}

const DEFAULT_PROFILE_ID = "default";

export function modelRef(provider: string, model: string): string {
  const providerValue = provider.trim();
  const modelValue = model.trim();
  if (modelValue === "") return "";
  if (providerValue === "") return modelValue;
  return modelValue.startsWith(`${providerValue}/`) ? modelValue : `${providerValue}/${modelValue}`;
}

function keptWindow(provider: string, model: string, previous: ModelTarget | null | undefined): number | null {
  return previous && modelRef(previous.provider, previous.model) === modelRef(provider, model) ? previous.contextWindow : null;
}

function primaryTarget(patch: DefaultProfilePatch, previous: ModelTarget | undefined): ModelTarget {
  const provider = patch.provider.trim();
  let model = patch.model.trim();
  if (model === "") model = previous?.model ?? "";
  if (provider !== "" && model.startsWith(`${provider}/`) && model.length > provider.length + 1) {
    model = model.slice(provider.length + 1);
  }
  const reasoning = patch.reasoning?.trim() || previous?.reasoning || "provider-default";
  return { provider, model, reasoning, contextWindow: keptWindow(provider, model, previous) };
}

function fallbackTarget(
  raw: string | undefined,
  primaryProvider: string,
  primary: ModelTarget,
  previous: ModelTarget | null | undefined,
): ModelTarget | null {
  const full = (raw ?? "").trim();
  if (full === "") return null;
  const slash = full.indexOf("/");
  const provider = slash > 0 ? full.slice(0, slash).trim() : primaryProvider.trim();
  const model = slash > 0 ? full.slice(slash + 1).trim() : full;
  if (model === "") return null;
  const fallback: ModelTarget = {
    provider,
    model,
    reasoning: previous?.reasoning || "provider-default",
    contextWindow: keptWindow(provider, model, previous),
  };
  if (modelRef(fallback.provider, fallback.model) === modelRef(primary.provider, primary.model)) {
    return null;
  }
  return fallback;
}

/** Replaces only the default model profile, keeping every other profile and its id. */
export async function updateDefaultModelProfile(
  api: ModelProfilesApi,
  patch: DefaultProfilePatch,
): Promise<ModelProfile[]> {
  const profiles = (await api.modelProfiles()) ?? [];
  const currentDefault = profiles.find((profile) => profile.id === DEFAULT_PROFILE_ID);
  const primary = primaryTarget(patch, currentDefault?.primary);
  const fallback = fallbackTarget(patch.fallback, primary.provider, primary, currentDefault?.fallback);
  const nextDefault: ModelProfile = {
    id: DEFAULT_PROFILE_ID,
    name: currentDefault?.name || "Default",
    primary,
    fallback:
      fallback && patch.fallbackReasoning?.trim()
        ? { ...fallback, reasoning: patch.fallbackReasoning.trim() }
        : fallback,
  };
  const next = profiles.some((profile) => profile.id === DEFAULT_PROFILE_ID)
    ? profiles.map((profile) => (profile.id === DEFAULT_PROFILE_ID ? nextDefault : profile))
    : [nextDefault, ...profiles];
  return api.setModelProfiles(next);
}
