// Providers whose address and key the person typed on the server's computer. They live in memory only:
// the computer that keeps the keys hands them over at startup and on every change.
import { KeyedProviderSchema, type KeyedProvider } from "@kou/protocol";
import { log } from "../logger.js";
import { pickKind } from "./provider-kind.js";

const keyedByProvider = new Map<string, KeyedProvider>();

/** Validates and keeps one provider; an error never repeats what was sent. */
export function setKeyedProvider(input: unknown): KeyedProvider {
  const parsed = KeyedProviderSchema.safeParse(input);
  if (!parsed.success) throw new Error("the provider is not valid");
  const baseURL = parseProviderAddress(parsed.data.baseURL, true);
  if (baseURL === null) throw new Error("the address is not valid");
  const provider = { ...parsed.data, baseURL };
  // Without a key that client would take the owner's OPENAI_API_KEY and send it to this address.
  if (provider.apiKey === "" && (provider.api === "openai-responses" || pickKind(provider.provider, baseURL) === "openai")) {
    throw new Error("this provider needs a key");
  }
  keyedByProvider.set(provider.provider, provider);
  return provider;
}

/** Takes the startup list out of the environment, so no child process inherits the keys. */
export function takeKeyedProvidersFromEnv(env: NodeJS.ProcessEnv): void {
  const raw = env["KOU_PROVIDERS"];
  delete env["KOU_PROVIDERS"];
  if (raw === undefined || raw.trim() === "") return;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list)) {
    log.warn("[providers] KOU_PROVIDERS is not a JSON array and was ignored");
    return;
  }
  list.forEach((item, index) => {
    try {
      setKeyedProvider(item);
    } catch (err) {
      log.warn(`[providers] KOU_PROVIDERS item ${index + 1} was ignored: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

export function keyedProvider(provider: string): KeyedProvider | undefined {
  return keyedByProvider.get(provider);
}

export function keyedProviders(): KeyedProvider[] {
  return [...keyedByProvider.values()];
}

export function forgetKeyedProvider(provider: string): void {
  keyedByProvider.delete(provider);
}

export function clearKeyedProviders(): void {
  keyedByProvider.clear();
}

/** A custom provider address, already normalized. HTTPS, or HTTP only for the local machine: a paired
 *  device does not decide alone to send a key in plain text to another part of the network. The person at
 *  the server's computer may, with `anyHost`: that is how a model server in their own network is reached. */
export function parseProviderAddress(raw: string, anyHost = false): string | null {
  if (raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  const loopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (anyHost || loopback))) return null;
  return raw.trim().replace(/\/+$/, "");
}
