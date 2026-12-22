import { writeTuningChoice } from "./settings-store.js";
import type { SearchChoice, SttChoice, VoiceChoice } from "./settings-store.js";
import type { SettingsDeps } from "./settings.js";
import type { AppBase } from "../app-bootstrap.js";
import type { ModelsSubsystem } from "../models/app-models.js";
import type { VoiceSubsystem } from "../app-voice.js";
import type { MemorySubsystem } from "../app-memory.js";

interface LiveSettingsDeps {
  base: AppBase;
  models: ModelsSubsystem;
  voice: VoiceSubsystem;
  memory: MemorySubsystem;
}

export function createLiveSettings({ base, models, voice, memory }: LiveSettingsDeps) {
  const { dataDir, state, telemetry } = base;
  const tuning = {
    read: () => {
      const chosen = models.resolveModel();
      return { model: chosen.model, reasoning: chosen.reasoning };
    },
  };
  const settingsDeps: SettingsDeps = {
    voice: voice.voiceSettings,
    stt: () => state.sttChoice,
    memory: memory.settingsSnapshot,
    voiceModels: () => voice.snapshot(),
    memoryModels: () => memory.snapshot(),
    compactionThreshold: () => state.compactionThreshold,
    setVoice: (patch: VoiceChoice) => {
      voice.applyVoice(patch);
    },
    setStt: (patch: SttChoice) => {
      voice.applyStt(patch);
    },
    setMemory: (patch: SearchChoice) => {
      memory.applyChoice(patch);
    },
    setCompactionThreshold: (value: number) => {
      state.compactionThreshold = value;
      writeTuningChoice(dataDir, { compactionThreshold: value });
    },
    telemetry: () => ({ enabled: telemetry.enabled }),
    setTelemetry: (enabled: boolean) => telemetry.setEnabled(enabled),
  };
  return { tuning, settingsDeps };
}

export type LiveSettings = ReturnType<typeof createLiveSettings>;
