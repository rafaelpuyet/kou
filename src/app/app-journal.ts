import { createCompactionSummarizer } from "../session/compaction.js";
import type { ModelsSubsystem } from "./models/app-models.js";

export function createJournal({ models }: { models: ModelsSubsystem }) {
  const compactSummarize = createCompactionSummarizer({
    getModel: () => models.resolveModel().model,
    getModelError: (id?: string) => {
      if (id === undefined || id === models.resolveModel().model) return models.resolveModel().modelError;
      return models.modelRefError(id);
    },
    getFallbackReasoning: () => models.resolveModel().fallbackReasoning,
    getFallback: () => "",
    modelFor: (id) => models.createProviderFor(id).model,
  });

  return { compactSummarize };
}

export type Journal = ReturnType<typeof createJournal>;
