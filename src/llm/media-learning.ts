// Confirms or rejects input modalities from real provider calls: a finished call with media
// marks those modalities supported; an explicit unsupported-modality error marks them unsupported.
import type { LanguageModel } from "ai";
import type { ModelCapabilities } from "./provider-main.js";
import { capabilityField, mediaModalitiesIn, type MediaModality, unsupportedModalities } from "./model-media.js";

export interface MediaLearningDeps {
  capabilitiesFor: (ref: string) => ModelCapabilities | undefined;
  learn: (ref: string, patch: ModelCapabilities) => void;
}

function finishFailed(reason: unknown): boolean {
  if (typeof reason === "string") return reason === "error";
  if (typeof reason === "object" && reason !== null) {
    return (reason as { unified?: unknown }).unified === "error";
  }
  return false;
}

/** Wraps a model to record modality capabilities learned from the provider's answer. */
export function withMediaLearning(model: LanguageModel, ref: string, deps: MediaLearningDeps): LanguageModel {
  const target = model as unknown as {
    doGenerate?: (options: unknown) => Promise<unknown>;
    doStream?: (options: unknown) => Promise<unknown>;
  };
  const confirm = (modalities: readonly MediaModality[]): void => {
    const known = deps.capabilitiesFor(ref);
    const patch: ModelCapabilities = {};
    for (const modality of modalities) {
      const field = capabilityField(modality);
      if (known?.[field] === undefined) patch[field] = true;
    }
    if (Object.keys(patch).length > 0) deps.learn(ref, patch);
  };
  const reject = (error: unknown, modalities: readonly MediaModality[]): void => {
    const rejected = unsupportedModalities(error, modalities);
    if (rejected === undefined || rejected.length === 0) return;
    const patch: ModelCapabilities = {};
    for (const modality of rejected) patch[capabilityField(modality)] = false;
    deps.learn(ref, patch);
  };

  return new Proxy(model as unknown as object, {
    get(obj, prop, receiver) {
      if (prop === "doGenerate" && typeof target.doGenerate === "function") {
        return async (options: unknown): Promise<unknown> => {
          const modalities = mediaModalitiesIn((options as { prompt?: unknown } | undefined)?.prompt);
          try {
            const result = await target.doGenerate!(options);
            if (!finishFailed((result as { finishReason?: unknown } | null)?.finishReason)) confirm(modalities);
            return result;
          } catch (error) {
            reject(error, modalities);
            throw error;
          }
        };
      }
      if (prop === "doStream" && typeof target.doStream === "function") {
        return async (options: unknown): Promise<unknown> => {
          const modalities = mediaModalitiesIn((options as { prompt?: unknown } | undefined)?.prompt);
          let result: unknown;
          try {
            result = await target.doStream!(options);
          } catch (error) {
            reject(error, modalities);
            throw error;
          }
          const source = (result as { stream?: unknown } | null)?.stream;
          if (
            typeof source !== "object" ||
            source === null ||
            typeof (source as { getReader?: unknown }).getReader !== "function"
          ) {
            if (!finishFailed((result as { finishReason?: unknown } | null)?.finishReason)) confirm(modalities);
            return result;
          }
          const reader = (source as ReadableStream<Record<string, unknown>>).getReader();
          let settled = false;
          let streamError: unknown;
          let sawError = false;
          let finishReason: unknown;
          const settle = (ok: boolean, error?: unknown): void => {
            if (settled) return;
            settled = true;
            if (ok) confirm(modalities);
            else reject(error ?? new Error("model call failed"), modalities);
          };
          const stream = new ReadableStream<Record<string, unknown>>({
            async pull(controller) {
              try {
                const next = await reader.read();
                if (next.done) {
                  controller.close();
                  if (sawError) settle(false, streamError);
                  else if (finishFailed(finishReason)) settle(false, new Error("model call failed"));
                  else settle(true);
                  return;
                }
                const part = next.value;
                if (part?.["type"] === "error") {
                  sawError = true;
                  streamError = part["error"] ?? new Error("stream error");
                } else if (part?.["type"] === "finish") {
                  finishReason = part["finishReason"];
                }
                controller.enqueue(part);
              } catch (error) {
                settle(false, error);
                controller.error(error);
              }
            },
            async cancel(reason) {
              try {
                await reader.cancel(reason);
              } catch {
                // The upstream stream may already be closed or errored.
              }
            },
          });
          return { ...(result as Record<string, unknown>), stream };
        };
      }
      return Reflect.get(obj, prop, receiver);
    },
  }) as LanguageModel;
}
