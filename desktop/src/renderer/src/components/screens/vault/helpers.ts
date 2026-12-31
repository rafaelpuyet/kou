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

/** Groups the digits as they are printed on the card. */
export function formatCardNumber(value: string): string {
  const digits = value.replace(/\D/g, "").slice(0, 19);
  const groups = /^3[47]/.test(digits) ? /^(\d{4})(\d{1,6})?(\d+)?$/ : null;
  return (groups?.exec(digits)?.slice(1).filter(Boolean) ?? digits.match(/\d{1,4}/g) ?? []).join(" ");
}

/** MM/YY while typing, also from a pasted MM/YYYY. */
export function formatExpiry(value: string): string {
  let digits = value.replace(/\D/g, "");
  if (/^[2-9]/.test(digits) || /^\s*\d\s*\//.test(value)) digits = `0${digits}`;
  const year = digits.slice(2);
  const short = (year.length > 2 && year.startsWith("20") ? year.slice(2) : year).slice(0, 2);
  return short ? `${digits.slice(0, 2)}/${short}` : digits.slice(0, 2);
}
