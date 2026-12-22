// Shared helpers for OpenAI-compatible STT and TTS endpoints. The base URL is accepted with
// or without a trailing `/v1`: a bare host gets `/v1` appended, while an explicit path (or a
// URL that already ends in `/v1`) is kept as given.
export function normalizeOpenAiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  if (/\/v1$/i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.pathname === "" || url.pathname === "/") return `${trimmed}/v1`;
  } catch {
    // Not a valid URL: leave it untouched so the request fails with a clear message.
  }
  return trimmed;
}

export function openAiEndpoint(baseUrl: string, path: string): string {
  const base = normalizeOpenAiBaseUrl(baseUrl);
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

export function speechFormat(raw: unknown): "mp3" | "wav" {
  return raw === "wav" ? "wav" : "mp3";
}
