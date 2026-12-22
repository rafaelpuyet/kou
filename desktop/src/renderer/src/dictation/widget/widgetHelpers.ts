import { KouApi } from "../../api/client";
import { getBridge } from "../../lib/bridge";
import { readLocalJson, writeLocalJson } from "../../lib/storage";
import { pickLocalInstance } from "../helpers";

export type ErrorKey =
  | "dictation.micDenied"
  | "dictation.noLocal"
  | "dictation.empty"
  | "dictation.failed"
  | "dictation.inputBlocked";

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

export function focusTargetWindow(window: number): void {
  void localApi()
    .then((api) => api?.dictationFocus(window))
    .catch(() => undefined);
}
