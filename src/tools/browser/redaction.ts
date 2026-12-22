export const MASKED = "••••";

/** A card can come back grouped (`4111 1111…`) or bare; both must be caught. */
export function secretVariants(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed === "") return [];
  const variants = new Set([trimmed]);
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length >= 4) {
    variants.add(digits);
    variants.add(digits.replace(/(.{4})/g, "$1 ").trim());
  }
  return [...variants];
}

export function containsSecret(text: string, secrets: ReadonlySet<string>): boolean {
  for (const secret of secrets) {
    if (text.includes(secret)) return true;
  }
  return false;
}

export function redactSecrets(text: string, secrets: ReadonlySet<string>): string {
  let out = text;
  // Longest first: masking a short value inside a card number would leave the rest of it readable.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join(MASKED);
  return out;
}
