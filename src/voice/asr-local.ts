import { ModelSlot } from "../local-runtime/model-ttl.js";
import { COHERE_BIG_MODEL, COHERE_NANO_MODEL, holdCohereServer, isCohereLocalModel, loadCohereAsr } from "./cohere-local.js";
import type { AudioDecoderSeams } from "./audio-decode.js";

export const DEFAULT_STT_MODEL = COHERE_NANO_MODEL;

/** Local model choices offered in the UI, with rough download sizes in MB. */
export const LOCAL_STT_MODELS: ReadonlyArray<{ id: string; sizeMb: number }> = [
  { id: COHERE_NANO_MODEL, sizeMb: 500 },
  { id: COHERE_BIG_MODEL, sizeMb: 2200 },
];

/** Older settings may still name a removed local Whisper model; they use the default. */
export function resolveLocalSttModel(model: string | undefined): string {
  const trimmed = model?.trim() ?? "";
  return isCohereLocalModel(trimmed) ? trimmed : DEFAULT_STT_MODEL;
}

export type AsrPipeline = (
  audio: Float32Array,
  options: { language?: string; signal?: AbortSignal },
) => Promise<{ text: string } | Array<{ text: string }>>;

export type AsrLoader = (
  model: string,
  sizeHintMb: number,
  onProgress?: (progress: number) => void,
) => Promise<AsrPipeline>;

export async function loadAsr(
  model: string,
  _sizeHintMb: number,
  onProgress?: (progress: number) => void,
): Promise<AsrPipeline> {
  return loadCohereAsr(resolveLocalSttModel(model), onProgress);
}

export interface LocalTranscribeOpts {
  model?: string;
  language?: string;
  likelyLanguage?: string;
  signal?: AbortSignal;

  load?: AsrLoader;

  decoders?: AudioDecoderSeams;
}

/** Shared TTL-managed slots keyed by model name. */
const asrSlots = new Map<string, ModelSlot<AsrPipeline>>();

function slotFor(model: string): ModelSlot<AsrPipeline> {
  let slot = asrSlots.get(model);
  if (!slot) {
    slot = new ModelSlot(`stt:${model}`);
    asrSlots.set(model, slot);
  }
  return slot;
}

/** Test-only: evicts all cached ASR pipelines. */
export function clearAsrSlots(): void {
  for (const slot of asrSlots.values()) slot.evict();
  asrSlots.clear();
}

function sizeHintFor(model: string): number {
  return LOCAL_STT_MODELS.find((entry) => entry.id === model)?.sizeMb ?? 0;
}

export function asrFor(
  model: string,
  load: AsrLoader,
  onProgress?: (progress: number) => void,
): Promise<AsrPipeline> {
  return slotFor(model).get(() => load(model, sizeHintFor(model), onProgress));
}

/** Loads a local model into the shared slot (downloads it if missing). Used by provisioning. */
export async function warmAsr(
  model: string = DEFAULT_STT_MODEL,
  opts: { load?: AsrLoader; onProgress?: (progress: number) => void } = {},
): Promise<void> {
  const resolved = resolveLocalSttModel(model);
  await asrFor(resolved, opts.load ?? loadAsr, opts.onProgress);
}

/** Keeps the local model loaded (slot and llama-server) until the returned release is called. */
export function holdAsr(model: string = DEFAULT_STT_MODEL): () => void {
  const releaseSlot = slotFor(resolveLocalSttModel(model)).hold();
  const releaseServer = holdCohereServer();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseServer();
    releaseSlot();
  };
}

