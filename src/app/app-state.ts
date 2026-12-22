import type { Catalog } from "../gateway/push/channel.js";
import type { KouConfig } from "../config/index.js";
import { readSearchChoice, readSttChoice, readTuningChoice, readVoiceChoice } from "./settings/settings-store.js";
import type { SearchChoice, SttChoice, VoiceChoice } from "./settings/settings-store.js";

export interface AppState {
  catalogCache: { at: number; data: Catalog } | null;
  compactionThreshold: number;
  voiceChoice: VoiceChoice;
  sttChoice: SttChoice;
  searchChoice: SearchChoice;
}

export function createAppState(config: KouConfig, dataDir: string): AppState {
  const tuningChoice = readTuningChoice(dataDir);
  return {
    catalogCache: null,
    compactionThreshold: tuningChoice.compactionThreshold ?? config.compactionThreshold,
    voiceChoice: readVoiceChoice(dataDir),
    sttChoice: readSttChoice(dataDir),
    searchChoice: readSearchChoice(dataDir),
  };
}
