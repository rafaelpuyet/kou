import type {
  ModelCatalog,
  ModelProfile,
  ModelProfilePatch,
  ModelTarget,
} from "../../../api/models";
import type { MessageKey } from "../../../i18n";
import { modelRef } from "../../../lib/modelProfiles";
import { parseContextOverride } from "../tuning";
import { levelLabel, modelLevels, providerName, type Translate } from "../helpers";

export const REASONING_LEVELS = [
  "provider-default",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "none",
] as const;

export interface TargetRow {
  provider: string;
  model: string;
  reasoning: string;
  contextWindow: string;
}

export interface ProfileRow {
  key: number;
  id?: string;
  name: string;
  primary: TargetRow;
  fallback: TargetRow;
}

export function emptyTarget(): TargetRow {
  return { provider: "", model: "", reasoning: "provider-default", contextWindow: "" };
}

function targetRowFrom(target: ModelTarget): TargetRow {
  return {
    provider: target.provider,
    model: target.model,
    reasoning: target.reasoning || "provider-default",
    contextWindow: target.contextWindow === null ? "" : String(target.contextWindow),
  };
}

export function rowsFrom(profiles: ModelProfile[], nextId: () => number): ProfileRow[] {
  return profiles.map((profile) => ({
    key: nextId(),
    id: profile.id,
    name: profile.name,
    primary: targetRowFrom(profile.primary),
    fallback: profile.fallback ? targetRowFrom(profile.fallback) : emptyTarget(),
  }));
}

export function rowErrorKey(row: ProfileRow, allRows: ProfileRow[]): MessageKey | null {
  const name = row.name.trim();
  if (name === "" || name.length > 64) return "settings.modelProfileInvalidName";
  const nameKey = name.toLowerCase();
  if (allRows.some((other) => other.key !== row.key && other.name.trim().toLowerCase() === nameKey)) {
    return "settings.modelProfileDuplicate";
  }
  if (row.primary.provider.trim() === "") return "settings.modelProfileProviderRequired";
  if (row.primary.model.trim() === "") return "settings.modelProfileModelRequired";
  if (!parseContextOverride(row.primary.contextWindow).ok) return "settings.contextWindowInvalid";
  const fallbackProvider = row.fallback.provider.trim();
  const fallbackModel = row.fallback.model.trim();
  if ((fallbackProvider === "") !== (fallbackModel === "")) {
    return "settings.modelProfileFallbackIncomplete";
  }
  if (fallbackProvider !== "" && !parseContextOverride(row.fallback.contextWindow).ok) {
    return "settings.contextWindowInvalid";
  }
  return null;
}

export function validationKey(rows: ProfileRow[]): MessageKey | null {
  for (const row of rows) {
    const error = rowErrorKey(row, rows);
    if (error !== null) return error;
  }
  return null;
}

export function splitCatalogChoice(
  value: string,
  catalog: ModelCatalog | null,
  fallbackProvider: string,
): { provider: string; model: string } {
  const trimmed = value.trim();
  if (catalog) {
    for (const provider of catalog.providers) {
      const entry = provider.models.find((item) => item.id === trimmed);
      if (entry) {
        const prefix = `${provider.name}/`;
        return {
          provider: provider.name,
          model: entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id,
        };
      }
    }
  }
  const slash = trimmed.indexOf("/");
  if (slash >= 0) {
    return { provider: trimmed.slice(0, slash).trim(), model: trimmed.slice(slash + 1).trim() };
  }
  return { provider: fallbackProvider, model: trimmed };
}

export function targetSummary(target: Pick<TargetRow, "provider" | "model">): string {
  const model = target.model.trim();
  if (model === "") return "";
  const provider = target.provider.trim();
  return provider === "" ? model : `${providerName(provider)} / ${model}`;
}

export function catalogModelValue(target: TargetRow, catalog: ModelCatalog | null): string {
  const provider = target.provider.trim();
  const model = target.model.trim();
  if (model === "") return "";
  const combined = provider === "" ? model : `${provider}/${model}`;
  if (catalog) {
    const entries = catalog.providers.flatMap((item) =>
      item.models.map((entry) => ({ provider: item.name, id: entry.id })),
    );
    const match =
      entries.find((entry) => entry.provider === provider && entry.id === combined) ??
      entries.find((entry) => entry.provider === provider && entry.id === model) ??
      entries.find((entry) => entry.id === combined) ??
      entries.find((entry) => entry.id === model);
    if (match) return match.id;
  }
  return modelRef(provider, model);
}

function targetPayload(target: TargetRow): ModelTarget {
  const parsed = parseContextOverride(target.contextWindow);
  return {
    provider: target.provider.trim(),
    model: target.model.trim(),
    reasoning: target.reasoning || "provider-default",
    contextWindow: parsed.ok ? parsed.value : null,
  };
}

export function payloadFromRows(rows: ProfileRow[]): ModelProfilePatch[] {
  return rows.map((row) => {
    const hasFallback = row.fallback.provider.trim() !== "" && row.fallback.model.trim() !== "";
    return {
      ...(row.id ? { id: row.id } : {}),
      name: row.name.trim(),
      primary: targetPayload(row.primary),
      fallback: hasFallback ? targetPayload(row.fallback) : null,
    };
  });
}

export function signature(rows: ProfileRow[]): string {
  return JSON.stringify(
    rows.map((row) => ({
      id: row.id ?? "",
      name: row.name.trim(),
      primary: {
        provider: row.primary.provider.trim(),
        model: row.primary.model.trim(),
        reasoning: row.primary.reasoning,
        contextWindow: row.primary.contextWindow.trim(),
      },
      fallback: {
        provider: row.fallback.provider.trim(),
        model: row.fallback.model.trim(),
        reasoning: row.fallback.reasoning,
        contextWindow: row.fallback.contextWindow.trim(),
      },
    })),
  );
}

export function targetLevels(target: TargetRow, catalog: ModelCatalog | null): string[] {
  const published = modelLevels(catalog, catalogModelValue(target, catalog));
  const levels: string[] = published ? ["provider-default", ...published] : [...REASONING_LEVELS];
  return levels.includes(target.reasoning) ? levels : [...levels, target.reasoning];
}

export function reasoningLabel(level: string, t: Translate): string {
  return level === "provider-default" ? t("settings.reasoningDefault") : levelLabel(level, t);
}
