import type { PushOptions } from "../../gateway/index.js";
import type { ConnectorCredential } from "../../llm/connectors/types.js";
import {
  COMPANIONS,
  declareConnectors,
  detectConnectors,
  dismissProvider,
  extractCredential,
  persistProviderEntry,
  persistProviderSource,
  removeProviderEntry,
  removeProviderSource,
} from "../../llm/connectors/index.js";
import { testCredential, testModel } from "../../llm/connectors/probe.js";
import { forgetProvider, registerCredential } from "../../llm/credentials.js";
import { fetchCatalog, fetchDecisionModels, installedProviders, loadProvidersCatalog, splitModelId } from "../../llm/provider.js";
import type { AppBase } from "../app-bootstrap.js";
import type { ModelsSubsystem } from "./app-models.js";
import { linkCompanion } from "./accounts.js";

export type CatalogHandlers = Required<Pick<PushOptions, "catalog" | "connectors" | "providers">>;

interface CatalogDeps {
  base: AppBase;
  models: ModelsSubsystem;
}

export function createCatalogHandlers({ base, models }: CatalogDeps): CatalogHandlers {
  const { dataDir, state } = base;
  const catalog = async () => {
    // All catalog providers, in parallel: the phone chooses provider and
    // then model. It is cached for a while because opening the picker should not cost three
    // provider calls on every tap.
    const now = Date.now();
    if (state.catalogCache !== null && now - state.catalogCache.at < 60_000)
      return state.catalogCache.data;
    // Fresh: a connector just wrote its provider to the installation and requesting the list
    // needs to see it without restarting.
    const original = loadProvidersCatalog();
    const actual = { ...original };
    // Those this installation has as data (imported or configured). Built-in ones
    // resolve names, but are not an option to choose: without a key they do not answer.
    const own = installedProviders().filter((n) => actual[n] !== undefined);
    const names = [...own];
    const withPrefix = (provider: string, id: string): string => {
      const { prefix } = splitModelId(id);
      if (prefix !== undefined && original[prefix] !== undefined) return id;
      const entry = original[provider];
      if (entry !== undefined && entry.baseURL.trim() === "") return id;
      return `${provider}/${id}`;
    };
    const parts = await Promise.all(
      names.map(async (name) => {
        const context = { catalog: actual, catalogCwd: process.cwd() };
        const [fetched, decisionModels] = await Promise.all([
          fetchCatalog(name, context),
          fetchDecisionModels(name, context),
        ]);
        return {
          name,
          baseURL: actual[name]?.baseURL ?? "",
          models: fetched.map((m) => ({ ...m, id: withPrefix(name, m.id) })),
          decisionModels,
        };
      }),
    );
    // A provider with no published list is not hidden: it is shown empty and the person chooses
    // where it is from and types the model. Hiding it is what left someone with no way out
    // after importing an account that does answer.
    const result = {
      providers: parts,
      levels: ["low", "medium", "high", "xhigh"],
    };
    state.catalogCache = { at: now, data: result };
    return result;
  };
  // The machine's credential sources. The server reads and delivers; the client decides
  // where to store it, so an installation with a keychain leaves no keys in plain files.
  const connectors: CatalogHandlers["connectors"] = {
    declare: () => declareConnectors(),
    detect: () => {
      state.catalogCache = null;
      return detectConnectors();
    },
    test: (credential: ConnectorCredential) => testCredential(credential),
    extract: async (connector: string, source: string) => {
      const credential = await extractCredential(connector, source);
      const ref =
        credential.source === undefined
          ? undefined
          : { connector: credential.source.connector, source: credential.source.source };
      // The source reference enters the persistent data directory first: it survives a
      // restart even when providers.json lives in a non-persistent working directory.
      if (ref !== undefined) persistProviderSource(credential.provider, ref, dataDir);
      // The provider enters the installation as data before delivering the key: so the
      // next startup resolves it even if the client has not stored anything yet.
      persistProviderEntry(credential.provider, process.cwd(), credential.models ?? [], ref);
      // Valid from now: the model list and every turn re-read the source without waiting for
      // the server to restart.
      registerCredential(credential);
      const companion = ref === undefined ? undefined : linkCompanion(ref, dataDir);
      state.catalogCache = null;
      models.forgetProviderCapabilities(credential.provider);
      if (companion !== undefined) models.forgetProviderCapabilities(companion);
      void models.refreshCapabilities();
      return credential;
    },
  };
  const providers: CatalogHandlers["providers"] = {
    test: (model) => testModel(model, () => models.createProviderFor(model).model),
    remove: (name: string) => {
      const provider = name.trim();
      if (provider === "") throw new Error("provider name is required");
      const companion = COMPANIONS[provider];
      for (const id of companion === undefined ? [provider] : [provider, companion]) {
        removeProviderEntry(id, process.cwd());
        removeProviderSource(id, dataDir);
        forgetProvider(id);
        models.forgetProviderCapabilities(id);
      }
      if (Object.values(COMPANIONS).includes(provider)) dismissProvider(provider, dataDir);
      state.catalogCache = null;
      void models.refreshCapabilities();
    },
  };
  return { catalog, connectors, providers };
}
