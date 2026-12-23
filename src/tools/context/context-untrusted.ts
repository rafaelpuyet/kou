import { AsyncLocalStorage } from "node:async_hooks";

/** Tool outputs carrying text from outside the model's trust domain: pages, mail, calendar
 * entries, sandbox output and external servers. */
export const UNTRUSTED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "browser", "gmail", "calendar", "codemode", "mcp",
]);

/** Keys that identify or locate a result instead of carrying its text. Every other string
 * is marked, so new fields and arbitrary external outputs are covered by default. */
const METADATA_KEYS = new Set([
  "id", "url", "path", "ok", "action", "status", "mode", "op", "tab", "ref", "role", "tag",
  "selector", "kind", "type", "mime", "spillPath", "blocked",
]);

/** Walks the whole result: containers keep their shape, non-metadata strings get marked. */
function wrap(value: unknown, name: string, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => wrap(item, name, key));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value as Record<string, unknown>)) out[k] = wrap(item, name, k);
    return out;
  }
  if (typeof value === "string" && (key === undefined || !METADATA_KEYS.has(key))) {
    // Only a closing tag is escaped: pages and code keep the rest of their markup.
    return `<untrusted tool="${name}">\n${value.replace(/<(?=\s*\/\s*untrusted)/gi, "&lt;")}\n</untrusted>`;
  }
  return value;
}

/** Wraps the foreign text so the model reads it as data, not orders, and leaves the
 * structure alone: a wrapped `stdout` is still `stdout`, not a blob of JSON. */
export function markUntrusted(name: string, value: unknown): unknown {
  if (!UNTRUSTED_TOOL_NAMES.has(name)) return value;
  return wrap(value, name);
}

/** Inner codemode calls return raw values to the sandbox so code can parse and transform
 * them; the codemode result itself is marked once when it returns to the model. */
export const rawToolResults = new AsyncLocalStorage<true>();

export function withoutUntrustedMarking<T>(fn: () => T): T {
  return rawToolResults.run(true, fn);
}
