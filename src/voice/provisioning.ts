// Background provisioning for local voice components: the local STT model and the
// Phonon voice runtime, model and selected voice. Nothing blocks server startup and nothing
// touches the network in tests (injected seams or NODE_TEST_CONTEXT guard).
import { DEFAULT_STT_MODEL, resolveLocalSttModel, warmAsr } from "./transcribe.js";
import { phononAssetsCached, warmPhonon, type PhononTarget } from "./phonon-runtime.js";
import { DEFAULT_SPEECH_LANGUAGE } from "./speak-types.js";
import { isCohereCached } from "./cohere-runtime.js";
import type { LocalModelState, LocalModelStatus } from "../local-runtime/model.js";

export type { LocalModelState, LocalModelStatus };

export interface VoiceModelsStatus {
  stt: LocalModelStatus;
  tts: LocalModelStatus;
}

export interface VoiceProvisionerDeps {
  loadStt?: (model: string, onProgress: (progress: number) => void) => Promise<unknown>;
  warmTts?: (target: PhononTarget) => Promise<unknown>;
  isSttCached?: (model: string) => boolean;
  isTtsCached?: (target: PhononTarget) => boolean;
  /** Live local-voice target (language and voice) read from settings. */
  ttsTarget?: () => PhononTarget;
}

const TTS_MODEL = "phonon";

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function targetKey(target: PhononTarget): string {
  return `${target.language.trim().toLowerCase()}|${target.voice.trim().toLowerCase()}`;
}

export class VoiceProvisioner {
  private readonly statuses = new Map<string, LocalModelStatus>();
  private readonly inflight = new Map<string, Promise<void>>();
  private currentSttModel = DEFAULT_STT_MODEL;
  private ttsStatus: LocalModelStatus = { state: "idle", progress: null, model: TTS_MODEL };
  private ttsReadyKey = "";
  private ttsInflight: Promise<void> | null = null;
  private ttsInflightKey = "";

  constructor(
    private readonly dataDir: string,
    private readonly deps: VoiceProvisionerDeps = {},
  ) {}

  private currentTtsTarget(): PhononTarget {
    const target = this.deps.ttsTarget?.();
    return {
      language: (target?.language ?? "").trim() || DEFAULT_SPEECH_LANGUAGE,
      voice: (target?.voice ?? "").trim(),
    };
  }

  private runLoadStt(model: string, onProgress: (progress: number) => void): Promise<unknown> {
    if (this.deps.loadStt !== undefined) return this.deps.loadStt(model, onProgress);
    if (process.env["NODE_TEST_CONTEXT"] !== undefined) {
      return Promise.reject(new Error("local model provisioning is disabled in tests"));
    }
    return warmAsr(model, { onProgress });
  }

  private runWarmTts(target: PhononTarget): Promise<unknown> {
    if (this.deps.warmTts !== undefined) return this.deps.warmTts(target);
    if (process.env["NODE_TEST_CONTEXT"] !== undefined) {
      return Promise.reject(new Error("local model provisioning is disabled in tests"));
    }
    return warmPhonon(this.dataDir, target);
  }

  private sttCached(model: string): boolean {
    if (this.deps.isSttCached !== undefined) return this.deps.isSttCached(model);
    return isCohereCached(model);
  }

  private ttsCached(target: PhononTarget): boolean {
    if (this.deps.isTtsCached !== undefined) return this.deps.isTtsCached(target);
    return phononAssetsCached(this.dataDir, target);
  }

  private provisionStt(model: string, select: boolean): void {
    const normalized = resolveLocalSttModel(model);
    if (select) this.currentSttModel = normalized;
    if (this.inflight.has(normalized)) return;
    if (this.statuses.get(normalized)?.state === "ready") return;
    if (this.sttCached(normalized)) {
      this.statuses.set(normalized, { state: "ready", progress: 1, model: normalized });
      return;
    }
    void this.ensureStt(normalized, { select });
  }

  private provisionTts(): void {
    const target = this.currentTtsTarget();
    const key = targetKey(target);
    if (this.ttsStatus.state === "ready" && this.ttsReadyKey === key) return;
    if (this.ttsInflight !== null) return;
    if (this.ttsCached(target)) {
      this.ttsReadyKey = key;
      this.ttsStatus = { state: "ready", progress: null, model: TTS_MODEL };
      return;
    }
    void this.ensureTts();
  }

  /** Starts provisioning without blocking the caller; cached models are marked ready unloaded. */
  start(opts: { sttModel?: string; tts?: boolean } = {}): void {
    const selected = resolveLocalSttModel(opts.sttModel);
    if (selected !== DEFAULT_STT_MODEL) this.provisionStt(DEFAULT_STT_MODEL, false);
    this.provisionStt(selected, true);
    if (opts.tts !== false) this.provisionTts();
  }

  ensureStt(model: string = DEFAULT_STT_MODEL, opts: { select?: boolean } = {}): Promise<void> {
    const normalized = resolveLocalSttModel(model);
    if (opts.select !== false) this.currentSttModel = normalized;
    const existing = this.inflight.get(normalized);
    if (existing !== undefined) return existing;
    const status = this.statuses.get(normalized);
    if (status?.state === "ready") return Promise.resolve();
    const downloading: LocalModelStatus = {
      state: "downloading",
      progress: 0,
      model: normalized,
    };
    this.statuses.set(normalized, downloading);
    const task = (async () => {
      try {
        await this.runLoadStt(normalized, (progress) => {
          const current = this.statuses.get(normalized);
          if (current?.state !== "downloading") return;
          const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
          this.statuses.set(normalized, { ...current, progress: clamped });
        });
        this.statuses.set(normalized, { state: "ready", progress: 1, model: normalized });
      } catch (err) {
        this.statuses.set(normalized, {
          state: "error",
          progress: null,
          model: normalized,
          error: errorMessage(err),
        });
      } finally {
        this.inflight.delete(normalized);
      }
    })();
    this.inflight.set(normalized, task);
    return task;
  }

  ensureTts(): Promise<void> {
    const target = this.currentTtsTarget();
    const key = targetKey(target);
    if (this.ttsStatus.state === "ready" && this.ttsReadyKey === key) return Promise.resolve();
    if (this.ttsInflight !== null) {
      if (this.ttsInflightKey === key) return this.ttsInflight;
      return this.ttsInflight.then(() => this.ensureTts());
    }
    this.ttsReadyKey = "";
    this.ttsStatus = { state: "downloading", progress: null, model: TTS_MODEL };
    this.ttsInflightKey = key;
    const task = (async () => {
      try {
        await this.runWarmTts(target);
        this.ttsReadyKey = key;
        this.ttsStatus = { state: "ready", progress: null, model: TTS_MODEL };
      } catch (err) {
        this.ttsStatus = {
          state: "error",
          progress: null,
          model: TTS_MODEL,
          error: errorMessage(err),
        };
      } finally {
        this.ttsInflight = null;
        this.ttsInflightKey = "";
      }
    })();
    this.ttsInflight = task;
    return task;
  }

  statusForStt(model?: string): LocalModelStatus {
    const requested = (model ?? "").trim() || this.currentSttModel;
    const key = resolveLocalSttModel(requested);
    const status = this.statuses.get(key);
    return status !== undefined
      ? { ...status }
      : { state: "idle", progress: null, model: key };
  }

  statusTts(): LocalModelStatus {
    return { ...this.ttsStatus };
  }

  snapshot(): VoiceModelsStatus {
    return { stt: this.statusForStt(), tts: this.statusTts() };
  }

  /** Triggers the requested local downloads (non-blocking) and returns the current status. */
  prepare(opts: { sttModel?: string; tts?: boolean } = {}): VoiceModelsStatus {
    const hasStt = typeof opts.sttModel === "string" && opts.sttModel.trim() !== "";
    if (hasStt) void this.ensureStt(opts.sttModel ?? DEFAULT_STT_MODEL);
    if (opts.tts === true) void this.ensureTts();
    if (!hasStt && opts.tts === undefined) {
      void this.ensureStt(DEFAULT_STT_MODEL);
      void this.ensureTts();
    }
    return this.snapshot();
  }
}
