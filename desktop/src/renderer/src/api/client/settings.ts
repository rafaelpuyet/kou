import { translateNow } from "../../i18n";
import { KouApiRemote } from "./remote";
import { parseDecisionModel, parseInventory, parseModelProfilesSnapshot, parsePermissionsSnapshot, parseServerSettings, parseUsageSnapshot } from "../models";
import type { DecisionModel, ModelProfile, ModelProfilePatch, ModelTarget, PermissionsPatch, PermissionsSnapshot, ServerSettings, UsageSnapshot } from "../models";

function profileTarget(target: ModelTarget) {
  return {
    provider: target.provider.trim(),
    model: target.model.trim(),
    reasoning: target.reasoning.trim() || "provider-default",
    contextWindow: target.contextWindow,
  };
}

export class KouApiSettings extends KouApiRemote {
  async inventory() {
    const response = await this.request("GET", "/inventory");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseInventory(await response.json());
  }

  async settings(): Promise<ServerSettings | null> {
    const response = await this.request("GET", "/settings");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseServerSettings(await response.json());
  }

  async usage(days?: 7 | 30 | 0): Promise<UsageSnapshot | null> {
    const query = days !== undefined && days > 0 ? `?days=${days}` : "";
    const response = await this.request("GET", `/usage${query}`);
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseUsageSnapshot(await response.json());
  }

  async setSettings(patch: {
    voice?: {
      provider?: string;
      voice?: string;
      language?: string;
      speed?: number;
      engine?: {
        name: string;
        command: string;
        args: string[];
        format: "mp3" | "wav";
      };
      openai?: {
        baseUrl?: string;
        apiKey?: string;
        model?: string;
        voice?: string;
        format?: "mp3" | "wav";
      };
    };
    stt?: {
      provider?: string;
      language?: string;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
    };
    memory?: {
      embedder?: {
        provider?: "local" | "http";
        baseUrl?: string;
        model?: string;
        apiKey?: string;
      };
      reranker?: {
        provider?: "local" | "http" | "off";
        baseUrl?: string;
        model?: string;
        apiKey?: string;
      };
    };
    compactionThreshold?: number;
    telemetry?: { enabled: boolean };
  }): Promise<ServerSettings> {
    const payload: Record<string, unknown> = {};
    if (patch.voice !== undefined) payload.voice = patch.voice;
    if (patch.stt !== undefined) payload.stt = patch.stt;
    if (patch.memory !== undefined) payload.memory = patch.memory;
    if (patch.compactionThreshold !== undefined) payload.compactionThreshold = patch.compactionThreshold;
    if (patch.telemetry !== undefined) payload.telemetry = patch.telemetry;
    const response = await this.request("POST", "/settings", { json: payload });
    if (!response.ok) await this.fail(response);
    const parsed = parseServerSettings(await response.json());
    if (!parsed) throw new Error(translateNow("error.settingsEmpty"));
    return parsed;
  }

  async permissions(): Promise<PermissionsSnapshot | null> {
    const response = await this.request("GET", "/permissions");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parsePermissionsSnapshot(await response.json());
  }

  async setPermissions(patch: PermissionsPatch): Promise<PermissionsSnapshot> {
    const response = await this.request("POST", "/permissions", { json: patch });
    if (!response.ok) await this.fail(response);
    return parsePermissionsSnapshot(await response.json());
  }

  async modelProfiles(): Promise<ModelProfile[] | null> {
    const response = await this.request("GET", "/model-profiles");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseModelProfilesSnapshot(await response.json()).profiles;
  }

  async setModelProfiles(profiles: ModelProfilePatch[]): Promise<ModelProfile[]> {
    const payload = {
      profiles: profiles.map((profile) => ({
        ...(profile.id ? { id: profile.id } : {}),
        name: profile.name.trim(),
        primary: profileTarget(profile.primary),
        fallback: profile.fallback ? profileTarget(profile.fallback) : null,
      })),
    };
    const response = await this.request("POST", "/model-profiles", { json: payload });
    if (!response.ok) await this.fail(response);
    return parseModelProfilesSnapshot(await response.json()).profiles;
  }

  async decisionModel(): Promise<DecisionModel | null> {
    const response = await this.request("GET", "/decision-model");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseDecisionModel(await response.json());
  }

  async setDecisionModel(model: DecisionModel): Promise<DecisionModel> {
    const response = await this.request("POST", "/decision-model", {
      json: { provider: model.provider.trim(), model: model.model.trim() },
    });
    if (!response.ok) await this.fail(response);
    return parseDecisionModel(await response.json());
  }
}
