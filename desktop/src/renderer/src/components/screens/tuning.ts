// Pure helpers for the context window control.
export const MIN_CONTEXT_WINDOW = 1000;
export const MAX_CONTEXT_WINDOW = 10_000_000;

export function formatTokens(value: number, locale = "en"): string {
  return Math.round(value).toLocaleString(locale === "es" ? "es" : "en");
}

export type OverrideParse = { ok: true; value: number | null } | { ok: false };

export function parseContextOverride(raw: string): OverrideParse {
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  if (!/^\d+$/.test(text)) return { ok: false };
  const value = Number(text);
  if (!Number.isInteger(value) || value < MIN_CONTEXT_WINDOW || value > MAX_CONTEXT_WINDOW) {
    return { ok: false };
  }
  return { ok: true, value };
}
