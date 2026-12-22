import type { ModelCatalog } from "../../../api/models";

export interface ModelFieldsProps {
  idPrefix: string;
  catalog: ModelCatalog | null;
  model: string;
  reasoning: string;
  fallback: string;
  fallbackReasoning?: string;
  onModel: (value: string) => void;
  onReasoning: (value: string) => void;
  onFallback: (value: string) => void;
  onFallbackReasoning?: (value: string) => void;
  disabled?: boolean;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
}

export function buildOptions(catalog: ModelCatalog): ModelOption[] {
  const seen = new Set<string>();
  const options: ModelOption[] = [];
  for (const provider of catalog.providers) {
    for (const entry of provider.models) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const label = entry.id.startsWith(`${provider.name}/`)
        ? entry.id.slice(provider.name.length + 1)
        : entry.id;
      options.push({ id: entry.id, label, provider: provider.name });
    }
  }
  return options;
}
