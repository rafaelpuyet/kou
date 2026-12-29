// Credentials read from their sources at use time. The synchronized ones keep only the source
// reference: every request re-reads the source, so a key rotated by the owning client is used at
// once and no aging copy stays in memory or on disk.
//
// A manually entered key is kept for the run and can still be replaced live.

import { extractCredential } from "./connectors/index.js";
import type { ConnectorCredential, CredentialSource } from "./connectors/types.js";
import { clearKeyedProviders, keyedProvider } from "./keyed-providers.js";

export interface ResolvedCredential {
  provider: string;
  apiKey: string;
  apiKeyEnv?: string;
  baseURL?: string;
  env: Record<string, string>;
  /** It only signs requests to its own `baseURL`: a synchronized source or a hand-entered provider. */
  endpointBound: boolean;
}

interface FixedCredential {
  apiKey: string;
  apiKeyEnv?: string;
  baseURL?: string;
  env: Record<string, string>;
}

const fixedByProvider = new Map<string, FixedCredential>();
const sourceByProvider = new Map<string, CredentialSource>();

/** Variable a hand-entered provider's key travels under, only inside its own requests. */
export const KEYED_API_KEY = "KOU_KEYED_API_KEY";

function fixedCredential(provider: string): FixedCredential | undefined {
  const keyed = keyedProvider(provider);
  if (keyed === undefined) return fixedByProvider.get(provider);
  if (keyed.apiKey === "") return undefined;
  return { apiKey: keyed.apiKey, apiKeyEnv: KEYED_API_KEY, baseURL: keyed.baseURL, env: { [KEYED_API_KEY]: keyed.apiKey } };
}

/** Stores a provider credential for this run. A synchronized credential keeps only its source. */
export function registerCredential(
  credential: ConnectorCredential,
  source?: CredentialSource,
): void {
  const ref = source ?? credential.source;
  if (ref !== undefined) {
    sourceByProvider.set(credential.provider, { ...ref });
    return;
  }
  fixedByProvider.set(credential.provider, {
    apiKey: credential.apiKey,
    apiKeyEnv: credential.apiKeyEnv,
    baseURL: credential.baseURL,
    env: { ...(credential.env ?? {}), [credential.apiKeyEnv]: credential.apiKey },
  });
}

export function registerSourceCredential(provider: string, source: CredentialSource): void {
  sourceByProvider.set(provider, { ...source });
}

/** Forgets a manually entered key. A synchronized source stays bound to its source. */
export function unregisterCredential(provider: string): void {
  fixedByProvider.delete(provider);
}

/** Forgets every credential of a removed provider: its manual key and its synchronized source. */
export function forgetProvider(provider: string): void {
  fixedByProvider.delete(provider);
  sourceByProvider.delete(provider);
}

export function hasCredentialSource(provider: string): boolean {
  return sourceByProvider.has(provider);
}

/** Whether the key and the address of this provider belong together and may change together. */
export function isEndpointBound(provider: string): boolean {
  return sourceByProvider.has(provider) || keyedProvider(provider) !== undefined;
}

export function hasCredential(provider: string): boolean {
  return sourceByProvider.has(provider) || fixedCredential(provider) !== undefined;
}

/** The variables of a manually entered credential, or of the environment when none is registered.
 *  A synchronized source never falls back to a copy here. */
export function credentialEnv(provider: string): Record<string, string> {
  if (sourceByProvider.has(provider)) return {};
  return fixedCredential(provider)?.env ?? {};
}

export async function resolveCredential(provider: string): Promise<ResolvedCredential | undefined> {
  const ref = sourceByProvider.get(provider);
  if (ref !== undefined) {
    const credential = await extractCredential(ref.connector, ref.source, ref.home);
    if (credential.provider !== provider) {
      throw new Error(`connector source '${ref.source}' no longer belongs to provider '${provider}'`);
    }
    if (credential.apiKey.trim() === "") throw new Error("empty credential");
    return {
      provider,
      apiKey: credential.apiKey,
      apiKeyEnv: credential.apiKeyEnv,
      baseURL: credential.baseURL,
      env: { ...(credential.env ?? {}), [credential.apiKeyEnv]: credential.apiKey },
      endpointBound: true,
    };
  }
  const fixed = fixedCredential(provider);
  if (fixed === undefined) return undefined;
  return {
    provider,
    apiKey: fixed.apiKey,
    ...(fixed.apiKeyEnv === undefined ? {} : { apiKeyEnv: fixed.apiKeyEnv }),
    ...(fixed.baseURL === undefined ? {} : { baseURL: fixed.baseURL }),
    env: { ...fixed.env },
    endpointBound: isEndpointBound(provider),
  };
}

export function registeredProviders(): string[] {
  return [...new Set([...sourceByProvider.keys(), ...fixedByProvider.keys()])];
}

/** Tests only: the registry is module-level and must not leak between cases. */
export function clearCredentials(): void {
  clearKeyedProviders();
  fixedByProvider.clear();
  sourceByProvider.clear();
}
