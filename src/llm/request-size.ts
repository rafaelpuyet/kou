// Media travels encoded in the request body and providers refuse a body over their size whole, the
// summary that would shorten it included. Every model call is kept under one limit here.
import { isAbsolute } from "node:path";
import type { LanguageModel } from "ai";
import { log } from "../logger.js";
import { byteLengthOf } from "./messages.js";
import { errorStatus, errorText, rewriteMediaParts, type MediaModality, type RewrittenMedia } from "./model-media.js";

/** Encoded media in one request. Text is already bounded by the context window and fits in the
 *  margin left under the usual 50 to 64 MiB. */
const MAX_MEDIA_BYTES = 40 * 1024 * 1024;

const TOO_LARGE = /\b(?:request|payload|body|bodies)\b[^.\n]{0,40}\b(?:too large|at most|exceed)/i;

function encodedBytes(part: Record<string, unknown>): number {
  const data = part["data"] ?? part["image"];
  const inner = (data as { type?: unknown } | undefined)?.type === "data" ? (data as { data?: unknown }).data : data;
  return Math.ceil(((byteLengthOf(inner) ?? 0) * 4) / 3);
}

function mediaSizes(messages: readonly unknown[]): number[] {
  const sizes: number[] = [];
  rewriteMediaParts(messages, (_modality, part) => {
    sizes.push(encodedBytes(part));
    return false;
  });
  return sizes;
}

/** Replaces the oldest media with notes. It walks forward and frees half the limit each time it is
 *  crossed, so the same history always gets the same cut and later calls keep the cached prefix. */
function fitMedia<T>(messages: readonly T[], limit: number): RewrittenMedia<T> {
  let first = 0;
  let kept = 0;
  mediaSizes(messages).forEach((size, i, sizes) => {
    kept += size;
    if (kept <= limit) return;
    while (first < i && kept > limit / 2) kept -= sizes[first++]!;
    if (kept <= limit) return;
    kept = 0;
    first = i + 1;
  });
  let index = 0;
  const note = (part: Record<string, unknown>, modality: MediaModality): string => {
    const path = typeof part["filename"] === "string" ? part["filename"] : "";
    if (encodedBytes(part) > limit) return `[${modality} too large to send to this model: ${path || "unnamed file"}]`;
    return `[older ${modality} removed to keep the request small${isAbsolute(path) ? `; read ${path} to see it again` : ""}]`;
  };
  return rewriteMediaParts(messages, () => index++ < first, note);
}

function refusedForSize(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 413) return true;
  return (status === undefined || status === 400) && TOO_LARGE.test(errorText(error));
}

/** Bounds every call of a model. A provider with a smaller limit gets one lighter request, and the
 *  size it accepted holds for the rest of the run. */
export function withRequestLimit(model: LanguageModel): LanguageModel {
  const target = model as unknown as { doStream?: (options: { prompt: unknown[] }) => Promise<unknown> };
  let limit = MAX_MEDIA_BYTES;
  return new Proxy(model as unknown as object, {
    get(obj, prop, receiver) {
      if (prop !== "doStream" || typeof target.doStream !== "function") return Reflect.get(obj, prop, receiver);
      return async (options: { prompt: unknown[] }): Promise<unknown> => {
        const { messages: prompt } = fitMedia(options.prompt, limit);
        try {
          return await target.doStream!({ ...options, prompt });
        } catch (error) {
          const sizes = mediaSizes(prompt);
          if (sizes.length === 0 || !refusedForSize(error)) throw error;
          const total = sizes.reduce((sum, size) => sum + size, 0);
          limit = sizes.length === 1 ? total - 1 : Math.max(sizes.at(-1)!, Math.floor(total / 4));
          const lighter = fitMedia(prompt, limit);
          if (!lighter.changed) throw error;
          log.warn(`[llm] request refused for its size with ${total} bytes of media; sending it once more with up to ${limit}`);
          return await target.doStream!({ ...options, prompt: lighter.messages });
        }
      };
    },
  }) as LanguageModel;
}
