export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}

export function validDomain(value: string): boolean {
  const raw = value.trim();
  if (!raw) return false;
  try {
    const host = new URL(raw.includes("://") ? raw : `https://${raw}`)
      .hostname.toLowerCase()
      .replace(/\.+$/, "");
    return host !== "" && (host === "localhost" || host.includes("."));
  } catch {
    return false;
  }
}

export function validExpiry(value: string): boolean {
  const match = /^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/.exec(value.trim());
  if (!match) return false;
  const month = Number(match[1]);
  return month >= 1 && month <= 12;
}
