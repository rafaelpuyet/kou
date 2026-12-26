import type { PushOptions } from "../gateway/index.js";
import { finishSetup, setupFinished } from "../setup/setup.js";
import type { AppBase } from "./app-bootstrap.js";
import type { MemorySubsystem } from "./app-memory.js";
import type { VoiceSubsystem } from "./app-voice.js";
import type { ModelsSubsystem } from "./models/app-models.js";

interface SetupDeps {
  base: Pick<AppBase, "dataDir">;
  models: Pick<ModelsSubsystem, "resolveModel" | "modelProfiles">;
  voice: Pick<VoiceSubsystem, "snapshot">;
  memory: Pick<MemorySubsystem, "snapshot">;
}

export function createSetupHandlers({ base: { dataDir }, models, voice, memory }: SetupDeps): NonNullable<PushOptions["setup"]> {
  return {
    state: async () => {
      const { tts, stt } = voice.snapshot();
      const { embedder, reranker } = memory.snapshot();
      const chosen = models.resolveModel();
      const target = models.modelProfiles[chosen.profile]?.primary;
      const model = chosen.modelError === undefined && target !== undefined
        ? { provider: target.provider, model: target.model }
        : null;
      return {
        step: setupFinished(dataDir) ? "done" : model === null ? "model" : "sessions",
        model,
        downloads: [
          { id: "tts", ...tts },
          { id: "stt", ...stt },
          { id: "embedder", ...embedder },
          { id: "reranker", ...reranker },
        ],
      };
    },
    finish: (sessions) => finishSetup(dataDir, sessions),
  };
}
