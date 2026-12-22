import { readFileSync, statSync, type Stats } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";

export const MAX_VIEW_MEDIA_BYTES = 20 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export type ViewMediaResult =
  | { ok: true; bytes: Buffer; contentType: string }
  | { ok: false; status: number; error: string };

/** Reads an image referenced by a view from any absolute path on the owner's machine. */
export function readViewMedia(rawPath: string): ViewMediaResult {
  const raw = rawPath.trim();
  if (raw === "" || !isAbsolute(raw)) {
    return { ok: false, status: 403, error: "path must be absolute" };
  }
  const path = resolve(raw);
  const contentType = IMAGE_TYPES[extname(path).toLowerCase()];
  if (contentType === undefined) {
    return { ok: false, status: 415, error: "only image files are allowed" };
  }
  let info: Stats;
  try {
    info = statSync(path);
  } catch {
    return { ok: false, status: 404, error: "file not found" };
  }
  if (!info.isFile()) {
    return { ok: false, status: 404, error: "file not found" };
  }
  if (info.size > MAX_VIEW_MEDIA_BYTES) {
    return { ok: false, status: 413, error: "image exceeds 20 MB" };
  }
  try {
    const bytes = readFileSync(path);
    if (bytes.length > MAX_VIEW_MEDIA_BYTES) {
      return { ok: false, status: 413, error: "image exceeds 20 MB" };
    }
    return { ok: true, bytes, contentType };
  } catch {
    return { ok: false, status: 404, error: "file not found" };
  }
}
