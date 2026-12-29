import { KouApi } from "../../api/client";
import { cleanAudio } from "../../lib/audioCleanup";
import { getBridge } from "../../lib/bridge";
import { readLocalJson, writeLocalJson } from "../../lib/storage";
import { encodeWav } from "../../lib/voice";
import { DICTATION_SAMPLE_RATE, hasSpeech, joinSamples, normalizePeak, pickLocalInstance, splitFinalChunks } from "../helpers";

export type ErrorKey =
  | "dictation.micDenied"
  | "dictation.noLocal"
  | "dictation.empty"
  | "dictation.failed"
  | "dictation.inputBlocked"
  | "dictation.slow"
  | "dictation.notTaken"
  | "dictation.partial";

export function insertErrorKey(failure: { error: string; partial?: boolean }): ErrorKey {
  if (failure.partial) return "dictation.partial";
  if (failure.error === "inserting the text took too long") return "dictation.slow";
  if (failure.error === "the target window did not take the text") return "dictation.notTaken";
  return failure.error.includes("SendInput failed for keyboard input") ? "dictation.inputBlocked" : "dictation.failed";
}

export interface PendingDictation {
  /** Transcribed text pieces, in order. */
  texts: string[];
  /** WAV pieces still waiting for transcription, in order after `texts`. */
  audio: Uint8Array[];
  next: number;
}

const DRAFT_STORAGE_KEY = "kou.dictation.draft.v1";

export function readSavedDraft(): string {
  const saved = readLocalJson<unknown>(DRAFT_STORAGE_KEY, "");
  return typeof saved === "string" ? saved : "";
}

export function saveDraft(text: string): void {
  writeLocalJson(DRAFT_STORAGE_KEY, text);
}

export function clearSavedDraft(): void {
  saveDraft("");
}

export const WAVE_BARS = 16;
export const DICTATION_WARM_INTERVAL_MS = 30_000;
export const TRANSCRIBE_RETRY_DELAY_MS = 250;
/** The model mishears the last words when the audio ends right after them. */
const END_SILENCE_SECONDS = 0.5;
export const DICTATION_PANEL_PADDING = 20;
/** Capture the microphone untouched: the cleanup chain runs once on stop instead. */
export const DICTATION_RECORDER_OPTIONS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Retries a transient transcription failure once before giving up. */
export async function transcribeWithRetry(api: KouApi, wav: Uint8Array) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await api.dictationTranscribe(wav, "dictation.wav");
      if (response.ok || response.error === "no speech was recognized") return response;
      if (attempt >= 1) return response;
    } catch (err) {
      if (attempt >= 1) throw err;
    }
    await sleep(TRANSCRIBE_RETRY_DELAY_MS);
  }
}

/** Transcribes the pieces still waiting, in order; returns the error that stopped it, if any. */
export async function transcribePieces(
  api: KouApi,
  pending: PendingDictation,
  wanted: () => boolean,
): Promise<string | null> {
  while (wanted() && pending.next < pending.audio.length) {
    const segment = pending.audio[pending.next];
    if (segment === undefined) break;
    const response = await transcribeWithRetry(api, segment);
    if (!response.ok && response.error !== "no speech was recognized") return response.error;
    pending.next += 1;
    const text = response.ok ? response.text.trim() : "";
    if (text !== "") pending.texts.push(text);
  }
  return null;
}

export async function localApi(): Promise<KouApi | null> {
  const kou = getBridge();
  if (!kou) return null;
  const state = await kou.instances.list();
  const local = pickLocalInstance(state);
  if (!local) return null;
  const token = (await kou.instances.token(local.id)) ?? "";
  return new KouApi({ baseUrl: local.baseUrl, token, scope: local.id });
}

export function prepareServerModel(): void {
  void localApi()
    .then((api) => api?.dictationPrepare())
    .catch(() => undefined);
}

export function releaseServerModel(): void {
  void localApi()
    .then((api) => api?.dictationRelease())
    .catch(() => undefined);
}

/**
 * Raises, cleans and cuts a recording into the pieces the model takes; empty when nobody spoke.
 * The live preview goes without the closing silence: after half a word it makes the model guess.
 */
export function prepareAudio(samples: Int16Array, peak: number, endSilence = END_SILENCE_SECONDS): Uint8Array[] {
  const normalized = normalizePeak(samples, undefined, undefined, peak);
  if (!hasSpeech(normalized)) return [];
  const silence = new Int16Array(endSilence * DICTATION_SAMPLE_RATE);
  return splitFinalChunks(cleanAudio(normalized))
    .filter((chunk) => hasSpeech(chunk))
    .map((chunk) => encodeWav(joinSamples([chunk, silence])));
}

/** The window in the foreground now, or null when it cannot be known. */
export async function captureTargetWindow(): Promise<number | null> {
  try {
    return (await (await localApi())?.dictationForeground()) ?? null;
  } catch {
    return null;
  }
}

export function focusTargetWindow(window: number): void {
  void localApi()
    .then((api) => api?.dictationFocus(window))
    .catch(() => undefined);
}
