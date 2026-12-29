import { processEnv } from "../../env.js";
import { hasCredential } from "../../llm/credentials.js";
import type { ProviderOptions } from "../../llm/provider-catalog.js";
import { isKeyedProvider, loadProvidersCatalog, officialClientFor, splitModelId } from "../../llm/provider.js";

/** Builds provider options for a canonical `provider/model` reference. Catalog providers resolve
 *  through their providers.json entry; manual endpoints fall back to the runtime endpoint env. */
export function providerOptionsFor(modelRef: string): ProviderOptions {
  const trimmed = modelRef.trim();
  const { prefix } = splitModelId(trimmed);
  if (prefix !== undefined && isKeyedProvider(prefix)) return { model: trimmed };
  const catalog = loadProvidersCatalog();
  const env = processEnv();
  const envProvider = (env["PROVIDER"] ?? "").trim();
  const envBase = (env["BASE_URL"] ?? "").trim();
  const envKey = (env["API_KEY"] ?? "").trim();
  const entry = prefix !== undefined ? catalog[prefix] : undefined;
  if (envProvider !== prefix && officialClientFor({ model: trimmed }) !== undefined) return { model: trimmed };
  if (prefix !== undefined && envProvider === prefix && (envBase !== "" || envKey !== "")) {
    return {
      name: prefix,
      ...(envBase !== "" ? { baseURL: envBase } : entry?.baseURL.trim() ? { baseURL: entry.baseURL.trim() } : {}),
      ...(envKey !== "" ? { apiKey: envKey } : {}),
      model: trimmed,
    };
  }
  if (prefix !== undefined && entry !== undefined && entry.baseURL.trim() !== "") {
    const entryKey = entry.apiKeyEnv ? (env[entry.apiKeyEnv] ?? "").trim() : "";
    const liveKey = hasCredential(prefix);
    // A lone API_KEY is OpenAI's: any other entry has its own address and must not receive it.
    const manualKey = envKey !== "" && envProvider === "" && (envBase !== "" || prefix === "openai");
    if (entryKey !== "" || liveKey || !manualKey) return { model: trimmed };
  }
  // An endpoint named for one provider does not answer for another that is no longer configured.
  if (prefix !== undefined && entry === undefined && !["", "openai-compatible"].includes(envProvider)) return { model: trimmed };
  if (prefix !== undefined) {
    return {
      name: prefix,
      ...(envBase !== "" ? { baseURL: envBase } : {}),
      ...(envKey !== "" ? { apiKey: envKey } : {}),
      model: trimmed,
    };
  }
  return {
    ...(envProvider !== "" ? { name: envProvider } : {}),
    ...(envBase !== "" ? { baseURL: envBase } : {}),
    ...(envKey !== "" ? { apiKey: envKey } : {}),
    model: trimmed,
  };
}
