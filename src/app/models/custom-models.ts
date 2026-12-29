// Model ids the person added to a provider that does not publish them. They are kept with the data:
// providers.json is rewritten when an account is linked again and may not survive a new container.
import { join } from "node:path";
import { writeFileAtomicSync } from "../../atomic.js";
import { readJsonObject, readJsonObjectToUpdate } from "../../storage/json-object.js";

const pathOf = (dataDir: string): string => join(dataDir, "custom-models.json");

function idsOf(stored: Record<string, unknown>, provider: string): string[] {
  const ids = Object.hasOwn(stored, provider) ? stored[provider] : undefined;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.trim() !== "") : [];
}

export function customModels(dataDir: string, provider: string): string[] {
  return idsOf(readJsonObject(pathOf(dataDir)) ?? {}, provider);
}

function update(dataDir: string, provider: string, change: (ids: string[]) => string[]): void {
  const stored = readJsonObjectToUpdate(pathOf(dataDir));
  const before = idsOf(stored, provider);
  const ids = change(before);
  if (ids.length === before.length) return;
  const { [provider]: _previous, ...others } = stored;
  const next = ids.length > 0 ? { ...others, [provider]: ids } : others;
  writeFileAtomicSync(pathOf(dataDir), `${JSON.stringify(next, null, 2)}\n`, 0o600);
}

/** The id as the provider knows it, without the provider's own prefix. */
const bare = (provider: string, model: string): string =>
  model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;

export function addCustomModel(dataDir: string, provider: string, model: string): void {
  update(dataDir, provider, (ids) => [...new Set([...ids, bare(provider, model)])]);
}

export function removeCustomModel(dataDir: string, provider: string, model: string): void {
  update(dataDir, provider, (ids) => ids.filter((id) => id !== bare(provider, model)));
}

export function forgetCustomModels(dataDir: string, provider: string): void {
  update(dataDir, provider, () => []);
}
