export const MASKED = "••••";

/** A value can come back grouped (`4111 1111…`), bare or encoded in a URL; all must be caught. */
export function secretVariants(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed === "") return [];
  const variants = new Set([trimmed, encodeURIComponent(trimmed), new URLSearchParams([["", trimmed]]).toString().slice(1)]);
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length >= 4) {
    variants.add(digits);
    variants.add(digits.replace(/(.{4})/g, "$1 ").trim());
  }
  return [...variants];
}

/** A security code inside a longer number is that number, not the code. */
function pattern(secret: string): RegExp {
  const literal = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(/^\d{1,4}$/.test(secret) ? `(?<!\\d)${literal}(?!\\d)` : literal, "g");
}

const squash = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Also catches a value the page wrote its own way: other separators, other case, one box per digit. */
export function containsSecret(text: string, secrets: ReadonlySet<string>): boolean {
  const bare = squash(text);
  for (const secret of secrets) {
    if (pattern(secret).test(text)) return true;
    const bareSecret = squash(secret);
    if (bareSecret.length >= 6 && bare.includes(bareSecret)) return true;
  }
  return false;
}

export function redactSecrets(text: string, secrets: ReadonlySet<string>): string {
  let out = text;
  // Longest first: masking a short value inside a card number would leave the rest of it readable.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.replace(pattern(secret), MASKED);
  return out;
}
