import type { ModelCatalog, ModelProvider } from "../../../api/models";
import { PAY_PER_USE_PROVIDER } from "../helpers";

export interface ModelFieldsProps {
  idPrefix: string;
  catalog: ModelCatalog | null;
  model: string;
  reasoning: string;
  fallback: string;
  fallbackReasoning?: string;
  /** Without it the model is chosen elsewhere. */
  onModel?: (value: string) => void;
  onReasoning: (value: string) => void;
  onFallback: (value: string) => void;
  onFallbackReasoning?: (value: string) => void;
  disabled?: boolean;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  free?: boolean;
  custom?: boolean;
}

export function buildOptions(catalog: ModelCatalog): ModelOption[] {
  const seen = new Set<string>();
  const options: ModelOption[] = [];
  const paidLast = [...catalog.providers].sort(
    (a, b) => Number(a.name === PAY_PER_USE_PROVIDER) - Number(b.name === PAY_PER_USE_PROVIDER),
  );
  for (const provider of paidLast) {
    for (const entry of provider.models) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const label = entry.id.startsWith(`${provider.name}/`)
        ? entry.id.slice(provider.name.length + 1)
        : entry.id;
      options.push({ id: entry.id, label, provider: provider.name, free: entry.free });
    }
  }
  return options;
}

/** The id as the provider itself writes it. */
export function bareModel(provider: string, model: string): string {
  const value = model.trim();
  return provider !== "" && value.startsWith(`${provider}/`) ? value.slice(provider.length + 1) : value;
}

/** The models of one provider, by the id a profile saves. */
export function providerOptions(provider: ModelProvider): ModelOption[] {
  return provider.models.map(({ id, free, custom }) => {
    const model = bareModel(provider.name, id);
    return { id: model, label: model, provider: provider.name, free, custom };
  });
}
