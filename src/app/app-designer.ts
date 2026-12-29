import { withFallback } from "../llm/fallback.js";
import { runOnce } from "../llm/loop.js";
import { currentRunScope, withUsageOrigin } from "../tools/run-scope.js";
import { createDesigner, type AskDesigner, type Designer } from "../view/designer/designer.js";
import type { ModelsSubsystem } from "./models/app-models.js";

const MAX_OUTPUT_TOKENS = 32_000;

/** Same model as the chat, backup included, in a clean context and without tools. */
export function appDesigner(models: Pick<ModelsSubsystem, "resolveModel" | "createProviderFor">): Designer {
  const ask: AskDesigner = async (system, content, accept, signal) => {
    const sessionId = currentRunScope()?.chatSessionId;
    const chosen = models.resolveModel(sessionId !== undefined ? { sessionId } : {});
    if (chosen.modelError !== undefined || chosen.model === "") return null;
    const ran = await withFallback({
      observe: chosen.observe,
      primary: chosen.model,
      ...(chosen.fallback !== "" ? { fallback: chosen.fallback } : {}),
      sameModelRetries: 0,
      ...(signal !== undefined ? { signal } : {}),
      run: async (model) => {
        const answer = await withUsageOrigin("system", () => runOnce({
          model: models.createProviderFor(model).model,
          system,
          messages: [{ role: "user", content }],
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          reasoning: "none",
          ...(signal !== undefined ? { abortSignal: signal } : {}),
        }));
        const accepted = accept(answer.text);
        if (accepted === null) throw new Error(`the design does not serve (${answer.finishReason}, ${answer.text.length} characters)`);
        return accepted;
      },
    });
    return ran.result;
  };
  return createDesigner(ask);
}
