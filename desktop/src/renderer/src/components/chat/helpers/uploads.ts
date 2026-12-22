export function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export const UPLOAD_ID = /^[a-f0-9]{32}$/;

export function isUploadId(value: string | undefined): value is string {
  return typeof value === "string" && UPLOAD_ID.test(value);
}

/** The server names voice upload receipts with 32 lowercase hex characters. */

/** The server names voice upload receipts with 32 lowercase hex characters. */
export function newUploadId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let out = "";
    for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
    return out;
  }
  let out = "";
  while (out.length < 32) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}
