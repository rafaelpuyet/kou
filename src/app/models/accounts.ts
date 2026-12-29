import {
  companionOf,
  persistedDataDirSources,
  persistProviderEntry,
  persistProviderSource,
  providerDismissed,
  providerOfConnector,
  readOriginSources,
  type ProviderSourceRef,
} from "../../llm/connectors/index.js";
import { hasCredentialSource, registerCredential, registerSourceCredential } from "../../llm/credentials.js";
import { installedProviders } from "../../llm/provider.js";
import { log } from "../../logger.js";

/** Makes the other provider of a linked account available. It is only listed: nothing selects it. */
export function linkCompanion(ref: ProviderSourceRef, dataDir: string): string | undefined {
  const companion = companionOf(ref);
  if (companion === undefined) return undefined;
  const { provider, connector, source } = companion;
  persistProviderSource(provider, { connector, source }, dataDir);
  persistProviderEntry(provider, process.cwd(), [], { connector, source });
  registerSourceCredential(provider, { connector, source });
  return provider;
}

/** Registers the linked accounts at startup. A synchronized credential keeps only its source: every
 *  request re-reads it, so the owning client can rotate it and no copy stays here. If the source is
 *  gone, the turn says so with a readable reason; nothing is blocked and no older key is used instead. */
export async function restoreAccounts(dataDir: string): Promise<void> {
  const declared = await readOriginSources({
    dataDir,
    onError: (source, reason) => log.warn(`[connectors] could not re-read ${source}: ${reason}`),
  });
  // A client may still declare an account the person unlinked: it stays out until it is linked again.
  const originSources = declared.filter((origin) => {
    const provider = origin.credential?.provider ?? providerOfConnector(origin.connector);
    return provider === undefined || !providerDismissed(provider, dataDir);
  });
  const originProviders: string[] = [];
  for (const origin of originSources) {
    if (origin.credential !== undefined) {
      registerCredential(origin.credential);
      originProviders.push(origin.credential.provider);
      continue;
    }
    const provider = providerOfConnector(origin.connector);
    if (provider !== undefined) {
      registerSourceCredential(provider, { connector: origin.connector, source: origin.source });
    }
  }
  // providers.json can live in a working directory that is not kept; the linked accounts are.
  const installed = installedProviders();
  for (const { provider, connector, source } of persistedDataDirSources(dataDir)) {
    if (!installed.includes(provider)) persistProviderEntry(provider, process.cwd(), [], { connector, source });
  }
  // An account linked before its second provider existed gets it here, once.
  for (const origin of originSources) {
    const provider = companionOf(origin)?.provider;
    if (provider === undefined || hasCredentialSource(provider) || providerDismissed(provider, dataDir)) continue;
    linkCompanion(origin, dataDir);
    originProviders.push(provider);
  }
  if (originProviders.length > 0) {
    log.info(`[connectors] credentials synchronized: ${originProviders.join(", ")}`);
  }
}
