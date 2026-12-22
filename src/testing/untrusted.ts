// Shared test helper: reads a tool result back through the `<untrusted>` marking
// so tests keep asserting the real payload (object or text).
const MARKER = /^<untrusted tool="[^"]*">\n([\s\S]*)\n<\/untrusted>$/;

/** The payload without its marking, recursively: marked strings, and the fields of an
 * object or array that carry them. */
export function untrustedPayload(value: unknown): unknown {
  if (typeof value === "string") {
    const match = MARKER.exec(value);
    if (match === null) return value;
    const body = match[1] ?? "";
    if (!body.startsWith("{") && !body.startsWith("[")) return body;
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }
  if (Array.isArray(value)) return value.map((item) => untrustedPayload(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = untrustedPayload(item);
    }
    return out;
  }
  return value;
}
