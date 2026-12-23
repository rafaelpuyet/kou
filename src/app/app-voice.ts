import {
  DEFAULT_STT_MODEL,
  holdAsr,
  resolveLocalSttModel,
  warmAsr,
} from "../voice/transcribe.js";
import type { SttProvider, TranscribeRuntimeSettings } from "../voice/transcribe.js";
import { phononChoice } from "../voice/phonon-release.js";
import type { VoiceSettings } from "../voice/speak.js";
import { VoiceProvisioner } from "../voice/provisioning.js";
import { log } from "../logger.js";
import { readSttChoice, readVoiceChoice, writeSttChoice, writeVoiceChoice } from "./settings/settings-store.js";
import type { SttChoice, VoiceChoice } from "./settings/settings-store.js";
import type { AppBase } from "./app-bootstrap.js";

function normalizeProvider(value: string | undefined): string {
  const provider = (value ?? "").trim();
  if (provider === "" || provider === "supertonic") return "phonon";
  return provider;
}

export function createVoiceSubsystem({ config, dataDir, state, provisioningEnabled }: AppBase) {
  const voiceSettings = (): VoiceSettings => {
    const openai = state.voiceChoice.openai ?? {};
    const provider = normalizeProvider(state.voiceChoice.provider ?? config.voice.provider);
    const saved = {
      voice: (state.voiceChoice.voice ?? config.voice.voice ?? "").trim(),
      language: state.voiceChoice.language ?? config.voice.language,
    };
    return {
      provider,
      ...(provider === "phonon" ? phononChoice(saved.language, saved.voice) : saved),
      speed: state.voiceChoice.speed ?? config.voice.speed,
      providers: { ...config.voice.providers, ...(state.voiceChoice.providers ?? {}) },
      openai: {
        baseUrl: openai.baseUrl ?? "",
        apiKey: openai.apiKey ?? "",
        model: openai.model ?? "",
        voice: openai.voice ?? "alloy",
        format: openai.format === "wav" ? "wav" : "mp3",
      },
    };
  };
  const sttRuntime = (): TranscribeRuntimeSettings => {
    const raw = (state.sttChoice.provider ?? process.env["KOU_STT_PROVIDER"] ?? "").trim().toLowerCase();
    const provider: SttProvider =
      raw === "local" || raw === "openai" || raw === "auto" ? raw : "local";
    const language = (state.sttChoice.language ?? process.env["STT_LANGUAGE"] ?? "").trim();
    const spoken = state.voiceChoice.language;
    const sttModel = (state.sttChoice.model ?? "").trim();
    const baseUrl = (state.sttChoice.baseUrl ?? "").trim();
    const apiKey = (state.sttChoice.apiKey ?? "").trim();
    return {
      provider,
      ...(language !== "" ? { language } : {}),
      ...(spoken !== undefined ? { likelyLanguage: spoken.split(/[-_]/)[0] ?? "" } : {}),
      ...(sttModel !== "" ? { model: sttModel } : {}),
      ...(baseUrl !== "" ? { baseUrl } : {}),
      ...(apiKey !== "" ? { apiKey } : {}),
    };
  };
  const voiceProvisioner = new VoiceProvisioner(dataDir, {
    ttsTarget: () => {
      const settings = voiceSettings();
      return { language: settings.language, voice: settings.voice };
    },
  });
  const localSttModel = (): string => {
    const runtime = sttRuntime();
    return runtime.provider === "local" ? resolveLocalSttModel(runtime.model) : DEFAULT_STT_MODEL;
  };
  const warmLocalStt = (): Promise<void> => {
    if (!provisioningEnabled) return Promise.resolve();
    return warmAsr(localSttModel());
  };
  const holdLocalStt = (): (() => void) => {
    if (!provisioningEnabled) return () => undefined;
    return holdAsr(localSttModel());
  };
  const DICTATION_HOLD_MS = 90_000;
  let dictationHold: (() => void) | undefined;
  let dictationHoldTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseDictationHold = (): void => {
    if (dictationHoldTimer !== undefined) clearTimeout(dictationHoldTimer);
    dictationHoldTimer = undefined;
    dictationHold?.();
    dictationHold = undefined;
  };
  const keepDictationWarm = (): void => {
    if (!provisioningEnabled) return;
    dictationHold ??= holdAsr(localSttModel());
    if (dictationHoldTimer !== undefined) clearTimeout(dictationHoldTimer);
    dictationHoldTimer = setTimeout(releaseDictationHold, DICTATION_HOLD_MS);
    dictationHoldTimer.unref();
  };
  if (provisioningEnabled) {
    voiceProvisioner.start({ sttModel: localSttModel(), tts: true });
    log.info("[voice] local models provisioning started in the background");
  }
  const applyVoice = (patch: VoiceChoice): void => {
    writeVoiceChoice(dataDir, patch);
    state.voiceChoice = readVoiceChoice(dataDir);
    if (provisioningEnabled && voiceSettings().provider === "phonon") {
      void voiceProvisioner.ensureTts();
    }
  };
  const applyStt = (patch: SttChoice): void => {
    const previousLocal = localSttModel();
    writeSttChoice(dataDir, patch);
    state.sttChoice = readSttChoice(dataDir);
    const runtime = sttRuntime();
    const nextLocal = localSttModel();
    if (provisioningEnabled && runtime.provider === "local" && nextLocal !== previousLocal) {
      void voiceProvisioner.ensureStt(nextLocal);
    }
  };
  return {
    voiceSettings,
    sttRuntime,
    warmLocalStt,
    holdLocalStt,
    keepDictationWarm,
    releaseDictationHold,
    snapshot: () => voiceProvisioner.snapshot(),
    prepare: (options: Parameters<VoiceProvisioner["prepare"]>[0]) => voiceProvisioner.prepare(options),
    applyVoice,
    applyStt,
  };
}

export type VoiceSubsystem = ReturnType<typeof createVoiceSubsystem>;
