import { withFallback } from "../llm/fallback.js";
import { defaultSessionId } from "../session/index.js";
import type { LanguageModel } from "ai";
import { runJournalFork } from "../memory/journal.js";
import { createCompactionSummarizer } from "../session/compaction.js";
import type { TranscriptMessage } from "../session/index.js";
import { withProviderSessionKey, withUsageOrigin } from "../tools/run-scope.js";
import { log } from "../logger.js";
import type { AppBase } from "./app-bootstrap.js";
import type { ModelsSubsystem } from "./models/app-models.js";

export function createJournal({ base, models }: { base: AppBase; models: ModelsSubsystem }) {
  const { dataDir, memoryOpts } = base;
  // Journal forks (compaction + 03:50 close) run in the background, serialized,
  // so they never block a turn or each other.
  let journalTail: Promise<string | undefined> = Promise.resolve("");
  const enqueueJournal = (
    span: TranscriptMessage[],
    date?: string,
    timing?: string,
  ): Promise<string | undefined> => {
    const session = defaultSessionId(dataDir);
    const chosen = models.resolveModel({sessionId: session});
    if (chosen.modelError !== undefined || chosen.model === "") return Promise.resolve(undefined);
    if (!date && span.length === 0) return Promise.resolve("");
    const snapshot = span.map((m) => ({ ...m }));
    journalTail = journalTail
      .then(() =>
        withProviderSessionKey(`journal:${session}`, () =>
          withUsageOrigin("system", () =>
            withFallback({
              primary: chosen.model,
              fallback: chosen.fallback,
              observe: chosen.observe,
              session,
              run: (model) => runJournalFork({
                dataDir,
                messages: snapshot,
                opts: memoryOpts,
                model: models.createProviderFor(model).model as LanguageModel,
                ...(timing ? {timing} : {}),
                ...(date !== undefined ? { date } : {}),
              }),
            }).then(({result}) => result),
          ),
        ),
      )
      .catch((err) => {
        log.error(`[journal] ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });
    return journalTail;
  };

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

  const drain = (): Promise<void> => journalTail.then(() => undefined);
  return { enqueueJournal, compactSummarize, drain };
}

export type Journal = ReturnType<typeof createJournal>;
