import type { PushOptions } from "../gateway/index.js";
import { finishSetup, setupFinished } from "../setup/setup.js";
import { readSetupChat, replyInSetup } from "../setup/setup-agent.js";
import type { AppBase } from "./app-bootstrap.js";
import type { MemorySubsystem } from "./app-memory.js";
import type { VoiceSubsystem } from "./app-voice.js";
import type { ModelsSubsystem } from "./models/app-models.js";

interface SetupDeps {
  base: Pick<AppBase, "dataDir">;
  models: Pick<ModelsSubsystem, "resolveModel" | "modelProfiles" | "createProviderFor">;
  voice: Pick<VoiceSubsystem, "snapshot">;
  memory: Pick<MemorySubsystem, "snapshot">;
}

export function createSetupHandlers({ base: { dataDir }, models, voice, memory }: SetupDeps): NonNullable<PushOptions["setup"]> {
  let busy = false;
  return {
    state: async () => {
      const { tts, stt } = voice.snapshot();
      const { embedder, reranker } = memory.snapshot();
      const chosen = models.resolveModel();
      const target = models.modelProfiles[chosen.profile]?.primary;
      const model = chosen.modelError === undefined && target !== undefined
        ? { provider: target.provider, model: target.model }
        : null;
      const done = setupFinished(dataDir);
      return {
        step: done ? "done" : model === null ? "model" : "sessions",
        model,
        ...(done ? { messages: [], proposal: null } : await readSetupChat(dataDir)),
        busy,
        downloads: [
          { id: "tts", ...tts },
          { id: "stt", ...stt },
          { id: "embedder", ...embedder },
          { id: "reranker", ...reranker },
        ],
      };
    },
    message: async (text) => {
      if (busy) return false;
      busy = true;
      try {
        await replyInSetup({ dataDir, resolveModel: models.resolveModel, createProviderFor: models.createProviderFor }, text);
        return true;
      } finally {
        busy = false;
      }
    },
    finish: (sessions) => finishSetup(dataDir, sessions),
  };
}
