// Images never enter the conversation as raw base64: any tool result carrying an
// inline `data:image/...` payload is spilled to a file and replaced with a path.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Only strings at least this long are candidates (real payloads are far bigger). */
const MIN_INLINE_CHARS = 1024;
/** A tool result is untrusted: the base64 is decoded only after this pre-check. */
const MAX_SPILL_BYTES = 5 * 1024 * 1024;
const UNSAVED_PLACEHOLDER = "[image omitted: the image payload could not be saved]";

const DATA_URL_RE = /^data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;

function extFor(subtype: string): string {
  const s = subtype.toLowerCase();
  if (s === "jpeg") return "jpg";
  if (s === "svg+xml") return "svg";
  return s.replace(/[^a-z0-9]/g, "") || "bin";
}

async function spill(dataDir: string, subtype: string, base64: string): Promise<Record<string, unknown>> {
  const buf = Buffer.from(base64, "base64");
  const dir = join(dataDir, "scratch", "images");
  await mkdir(dir, { recursive: true });
  const name = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${extFor(subtype)}`;
  const path = join(dir, name);
  await writeFile(path, buf);
  return { savedTo: path, bytes: buf.byteLength };
}

async function walk(dataDir: string, value: unknown): Promise<unknown> {
  if (typeof value === "string") {
    if (value.length < MIN_INLINE_CHARS) return value;
    const m = DATA_URL_RE.exec(value);
    if (m === null) return value;
    const b64 = (m[2] ?? "").replace(/\s+/g, "");
    if (b64.length * 0.75 > MAX_SPILL_BYTES) {
      return `[image omitted: ~${Math.floor(b64.length * 0.75)} bytes exceeds ${MAX_SPILL_BYTES}]`;
    }
    try {
      return await spill(dataDir, m[1] ?? "png", b64);
    } catch {
      return UNSAVED_PLACEHOLDER;
    }
  }
  if (Array.isArray(value)) return Promise.all(value.map((v) => walk(dataDir, v)));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = await walk(dataDir, v);
    return out;
  }
  return value;
}

/** Deep-walks a tool result, spilling inline image data URLs to files. Never throws. */
export async function materializeImages(dataDir: string, value: unknown): Promise<unknown> {
  try {
    return await walk(dataDir, value);
  } catch {
    return UNSAVED_PLACEHOLDER;
  }
}
