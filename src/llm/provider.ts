import { loadProvidersCatalog, splitModelId } from "./provider-catalog.js";
import type { ProviderCatalog } from "./provider-catalog.js";

export function resolveModelId(arg: string, catalog?: ProviderCatalog): string {
  const id = (arg ?? "").trim();
  if (id === "") throw new Error("model id cannot be empty (e.g. openai/gpt-4o-mini)");
  const { prefix } = splitModelId(id);
  if (prefix !== undefined) {
    const cat = catalog ?? loadProvidersCatalog();
    if (cat[prefix] === undefined) {
      const known = Object.keys(cat).sort().join(", ");
      throw new Error(
        `unknown model "${id}": prefix "${prefix}" not in catalog (known: ${known || "none"})`,
      );
    }
  }
  return id;
}

export {
  builtinProviderEntry,
  fetchCatalogModels,
  fetchDecisionModels,
  installedProviders,
  isKeyedProvider,
  loadProvidersCatalog,
  splitModelId,
} from "./provider-catalog.js";
export type { ProviderCatalog, ProviderResult } from "./provider-catalog.js";
export { resolveProviderPlan } from "./provider-plan.js";
export { currentProviderSessionKey, opencodeFetch, relaySessionId, responsesFetch } from "./provider-fetch.js";
export {
  createProvider,
  fetchCatalog,
  modelCapabilities,
  NO_MODEL_CAPABILITIES,
  officialClientCatalog,
  officialClientFor,
  resolveModelMetadata,
  UNKNOWN_MODEL_CAPABILITIES,
} from "./provider-main.js";
export type { CatalogModel, ModelCapabilities } from "./provider-main.js";
