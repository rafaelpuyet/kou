// Provider probes. Linking an account only asks for its model list; a model is called only when
// the person tests a specific one.

import { streamText } from "ai";
import { providerText } from "../../gateway/turn-error.js";
import { openModelRun } from "../native/client.js";
import { createProvider, fetchCatalogModels, type ProviderCatalog } from "../provider.js";
import { providerFor } from "./catalog.js";
import type { ConnectorCredential } from "./types.js";

export interface CredentialTest {
  ok: boolean;
  /** The model that was tested, when one was. */
  model: string;
  ms: number;
  /** The reason as given by the provider, trimmed: it is shown, not interpreted. */
  error?: string;
}

const PROBE_TIMEOUT_MS = 45_000;
const PROBE_PROMPT = "Reply only: ok";

/** The provider catalog entry, to resolve it like in a normal turn. */
function catalogOf(credential: ConnectorCredential): ProviderCatalog {
  const entry = providerFor(credential.provider);
  if (entry === undefined) return {};
  return {
    [credential.provider]: {
      api: entry.api,
      baseURL: entry.baseURL,
      apiKeyEnv: entry.apiKeyEnv,
      ...(entry.headers === undefined ? {} : { headers: entry.headers }),
      ...(entry.modelsQuery === undefined ? {} : { modelsQuery: entry.modelsQuery }),
      ...(entry.models === undefined ? {} : { models: entry.models }),
    },
  };
}

/** Asks for the model list. It informs, it never decides: a quota or an outage does not undo a link. */
export async function testCredential(
  credential: ConnectorCredential,
  now: () => number = Date.now,
): Promise<CredentialTest> {
  const started = now();
  const entry = providerFor(credential.provider);
  if (entry === undefined) {
    return {
      ok: false,
      model: "",
      ms: 0,
      error: "the product does not know this provider's address",
    };
  }
  const env = { ...(credential.env ?? {}), [credential.apiKeyEnv]: credential.apiKey };
  const catalog = catalogOf(credential);
  const redirectError = credential.source !== undefined;
  const listed = await fetchCatalogModels(credential.provider, {
    env,
    catalog,
    useRegistry: false,
    ...(redirectError ? { redirectError: true } : {}),
  });
  return listed.length > 0
    ? { ok: true, model: "", ms: now() - started }
    : { ok: false, model: "", ms: now() - started, error: "the provider did not return its model list" };
}

/** Probes a custom address with a specific model: an OpenAI-compatible API can be used without the
 *  product has a provider entry for it, and the person deserves to know before saving. */
export async function testAddress(opts: {
  baseURL: string;
  apiKey: string;
  model: string;
  api?: string;
}): Promise<CredentialTest> {
  const catalog: ProviderCatalog = {
    custom: {
      api: opts.api ?? "openai-completions",
      baseURL: opts.baseURL,
      apiKeyEnv: "KOU_CUSTOM_KEY",
    },
  };
  const env = { KOU_CUSTOM_KEY: opts.apiKey };
  return testModel(opts.model, () =>
    createProvider({ model: `custom/${opts.model}` }, { env, catalog, useRegistry: false }).model);
}

/** Asks one model for a real answer; a model that cannot even be built is a failed test, not a crash. */
export async function testModel(name: string, build: () => Parameters<typeof streamOnce>[0]): Promise<CredentialTest> {
  const started = Date.now();
  let answer: Awaited<ReturnType<typeof streamOnce>>;
  try {
    answer = await streamOnce(build());
  } catch (err) {
    answer = { ok: false, error: providerText(err) };
  }
  return { ...answer, model: name, ms: Date.now() - started };
}

/** A minimal model response: text, or the reason as given by the provider. A model that spends the
 *  whole allowance thinking did answer. */
export async function streamOnce(model: Parameters<typeof streamText>[0]["model"], signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
  let failure: unknown;
  const { providerOptions, onEnd } = openModelRun();
  const result = streamText({
    model,
    providerOptions,
    prompt: PROBE_PROMPT,
    maxOutputTokens: 32,
    abortSignal: signal ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]) : AbortSignal.timeout(PROBE_TIMEOUT_MS),
    maxRetries: 0,
    onError: ({ error }) => {
      failure = error;
    },
  });
  let text = "";
  try {
    for await (const delta of result.textStream) text += delta;
  } finally {
    onEnd();
  }
  if (text.trim() === "" && (failure !== undefined || (await result.finishReason) !== "length")) {
    return { ok: false, error: failure === undefined ? "the provider replied empty" : providerText(failure) };
  }
  return { ok: true };
}
