export type ProviderKind = "openai" | "openai-compatible" | "openai-responses" | "official-client";

export function pickKind(name: string, baseURL: string): ProviderKind {
  const n = name.trim().toLowerCase();
  if (n === "openai") return "openai";
  const b = baseURL.trim();
  // No endpoint: do NOT silently fall back to api.openai.com — a custom/bare
  // provider without BASE_URL is a misconfiguration, not OpenAI.
  if (b === "") return "openai-compatible";
  if (b.includes("api.openai.com")) return "openai";
  return "openai-compatible";
}
