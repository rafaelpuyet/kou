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
  providerDismissed,
  removeProviderEntry,
  removeProviderSource,
} from "../../llm/connectors/index.js";
import { testCredential, testModel } from "../../llm/connectors/probe.js";
import { forgetProvider, hasCredentialSource, registerCredential } from "../../llm/credentials.js";
import { forgetKeyedProvider, keyedProvider, setKeyedProvider } from "../../llm/keyed-providers.js";
import { processEnv } from "../../env.js";
import { fetchCatalog, fetchDecisionModels, installedProviders, isKeyedProvider, loadProvidersCatalog, officialClientCatalog, officialClientFor } from "../../llm/provider.js";
import type { AppBase } from "../app-bootstrap.js";
import type { ModelsSubsystem } from "./app-models.js";
import { clientSettings } from "../../llm/native/access.js";
import { officialClient, officialClients } from "../../llm/native/registry.js";
import { createClientHandlers } from "./app-clients.js";
import { linkCompanion } from "./accounts.js";
import { addCustomModel, customModels, forgetCustomModels, removeCustomModel } from "./custom-models.js";

export type CatalogHandlers = Required<Pick<PushOptions, "catalog" | "clients" | "connectors" | "providers">>;

interface CatalogDeps {
  base: AppBase;
  models: ModelsSubsystem;
}

/** The endpoint declared as PROVIDER/BASE_URL/API_KEY, under the name profiles use for it. */
function environmentEndpoint(): { name: string; baseURL: string } | undefined {
  const env = processEnv();
  const baseURL = (env["BASE_URL"] ?? "").trim();
  if (baseURL === "" && (env["API_KEY"] ?? "").trim() === "") return undefined;
  const name = (env["PROVIDER"] ?? "").trim() || (baseURL === "" ? "openai" : "openai-compatible");
  return { name, baseURL };
}

/** Drops the endpoint of a removed provider for this run, with the copy of its key made for OpenCode. */
function forgetEnvironmentEndpoint(provider: string): void {
  const env = processEnv();
  const keys = [keyedProvider(provider)?.apiKey];
  if (environmentEndpoint()?.name === provider) {
    keys.push(env["API_KEY"]?.trim());
    for (const name of ["PROVIDER", "BASE_URL", "API_KEY"]) delete env[name];
  }
  const copy = env["OPENCODE_GO_API_KEY"]?.trim();
  if ((provider === "oc-go" || provider === "opencode") && copy && keys.includes(copy)) delete env["OPENCODE_GO_API_KEY"];
}

const nameTaken = (name: string): boolean => installedProviders().includes(name) || environmentEndpoint()?.name === name;

/** Official clients the person turned on, unless a provider of the installation has their name. */
const activeClients = () => officialClients().filter((client) =>
  clientSettings(client.id).enabled && !nameTaken(client.id) && officialClientFor({ model: `${client.id}/` }) !== undefined);

export function createCatalogHandlers({ base, models }: CatalogDeps): CatalogHandlers {
  const { dataDir, state } = base;
  let revision = 0;
  // A list being fetched when something changes is already old: it is answered but not kept.
  const invalidate = (): void => {
    state.catalogCache = null;
    revision += 1;
  };
  const catalog = async () => {
    // All catalog providers, in parallel: the phone chooses provider and
    // then model. It is cached for a while because opening the picker should not cost three
    // provider calls on every tap.
    const now = Date.now();
    const asked = revision;
    if (state.catalogCache !== null && now - state.catalogCache.at < 60_000)
      return state.catalogCache.data;
    // Fresh: a connector just wrote its provider to the installation and requesting the list
    // needs to see it without restarting.
    const original = loadProvidersCatalog();
    const actual = { ...original };
    // Those this installation has as data (imported or configured). Built-in ones
    // resolve names, but are not an option to choose: without a key they do not answer.
    const own = installedProviders().filter((n) => actual[n] !== undefined);
    const declared = environmentEndpoint();
    const endpoint = declared && !isKeyedProvider(declared.name) && !hasCredentialSource(declared.name) ? declared : undefined;
    if (endpoint !== undefined) {
      const entry = original[endpoint.name];
      const baseURL = endpoint.baseURL || (entry?.baseURL ?? "");
      const apiKeyEnv = (processEnv()["API_KEY"] ?? "").trim() !== "" ? "API_KEY" : (entry?.apiKeyEnv ?? "");
      if (baseURL !== "") actual[endpoint.name] = { ...entry, api: entry?.api ?? "openai-completions", baseURL, apiKeyEnv };
    }
    const names = [...new Set([...own, ...(endpoint !== undefined && actual[endpoint.name] !== undefined ? [endpoint.name] : [])])];
    const withPrefix = (provider: string, id: string): string =>
      actual[provider]?.baseURL.trim() === "" || id.startsWith(`${provider}/`) ? id : `${provider}/${id}`;
    const withAdded = (provider: string, published: Array<{ id: string }>) => {
      const known = new Set(published.map((m) => m.id));
      const added = customModels(dataDir, provider)
        .map((id) => ({ id: `${provider}/${id}`, custom: true }))
        .filter((m) => !known.has(m.id));
      return [...published, ...added];
    };
    const fromClients = activeClients().map(async (client) => ({
      name: client.id,
      label: client.label,
      baseURL: "",
      models: withAdded(client.id, (await officialClientCatalog(client) ?? []).map((m) => ({ ...m, id: `${client.id}/${m.id}` }))),
      decisionModels: [],
      origin: "account" as const,
    }));
    const parts = await Promise.all([
      ...names.map(async (name) => {
        const context = { catalog: actual, catalogCwd: process.cwd() };
        const [fetched, decisionModels] = await Promise.all([
          fetchCatalog(name, context),
          fetchDecisionModels(name, { ...context, catalog: original }),
        ]);
        const published = fetched.map((m) => ({ ...m, id: withPrefix(name, m.id) }));
        const label = isKeyedProvider(name) ? keyedProvider(name)?.label : undefined;
        return {
          name,
          baseURL: actual[name]?.baseURL ?? "",
          models: withAdded(name, published),
          decisionModels,
          origin: hasCredentialSource(name) ? "account" as const : isKeyedProvider(name) ? "key" as const : "config" as const,
          ...(label ? { label } : {}),
        };
      }),
      ...fromClients,
    ]);
    // A provider with no published list is not hidden: it is shown empty and the person chooses
    // where it is from and types the model. Hiding it is what left someone with no way out
    // after importing an account that does answer.
    const result = {
      providers: parts,
      levels: ["low", "medium", "high", "xhigh"],
    };
    if (asked === revision) state.catalogCache = { at: now, data: result };
    return result;
  };
  // The machine's credential sources. The server reads and delivers; the client decides
  // where to store it, so an installation with a keychain leaves no keys in plain files.
  const connectors: CatalogHandlers["connectors"] = {
    declare: () => declareConnectors(),
    detect: () => {
      invalidate();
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
      invalidate();
      models.forgetProviderCapabilities(credential.provider);
      if (companion !== undefined) models.forgetProviderCapabilities(companion);
      void models.refreshCapabilities();
      return credential;
    },
  };
  const requireListed = (provider: string): void => {
    if (!nameTaken(provider) && !activeClients().some(({ id }) => id === provider)) throw new Error("unknown provider");
  };
  const clients = createClientHandlers({
    dataDir,
    nameTaken,
    changed: (provider) => {
      invalidate();
      models.forgetProviderCapabilities(provider);
      void models.refreshCapabilities();
    },
  });
  const providers: CatalogHandlers["providers"] = {
    addModel: (provider, model) => {
      requireListed(provider);
      addCustomModel(dataDir, provider, model);
      invalidate();
    },
    removeModel: (provider, model) => {
      requireListed(provider);
      removeCustomModel(dataDir, provider, model);
      invalidate();
    },
    setKeyed: (input) => {
      if (hasCredentialSource(input.provider)) throw new Error("a linked account already uses this name");
      setKeyedProvider(input);
      invalidate();
      models.forgetProviderCapabilities(input.provider);
      void models.refreshCapabilities();
    },
    removeKeyed: (provider) => {
      forgetEnvironmentEndpoint(provider);
      forgetKeyedProvider(provider);
      if (!hasCredentialSource(provider)) forgetCustomModels(dataDir, provider);
      invalidate();
      models.forgetProviderCapabilities(provider);
      void models.refreshCapabilities();
    },
    test: (model) => testModel(model, () => models.createProviderFor(model).model),
    remove: async (name: string) => {
      const provider = name.trim();
      if (provider === "") throw new Error("provider name is required");
      if (officialClient(provider) !== undefined && !nameTaken(provider)) {
        await clients.change(provider, { enabled: false });
        forgetCustomModels(dataDir, provider);
        return;
      }
      if (isKeyedProvider(provider)) throw new Error("this provider is managed on the server's computer");
      const companion = COMPANIONS[provider];
      for (const id of companion === undefined ? [provider] : [provider, companion]) {
        removeProviderEntry(id, process.cwd());
        if (hasCredentialSource(id) || providerDismissed(id, dataDir)) dismissProvider(id, dataDir);
        else removeProviderSource(id, dataDir);
        forgetProvider(id);
        forgetCustomModels(dataDir, id);
        models.forgetProviderCapabilities(id);
      }
      if (Object.values(COMPANIONS).includes(provider)) dismissProvider(provider, dataDir);
      invalidate();
      void models.refreshCapabilities();
    },
  };
  return { catalog, clients, connectors, providers };
}
