import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { gated } from "./context/context.js";
import type { ToolContext } from "./context/context.js";
import type { DecisionAnswer, DecisionRequest } from "../llm/decision-model.js";

export type ClassifyFn = (request: DecisionRequest, signal?: AbortSignal) => Promise<DecisionAnswer>;

/** Generic decision tool available only inside codemode `run`; never registered natively. */
export function createClassifyTool(
  ctx: Pick<ToolContext, "dataDir" | "policy">,
  classify: ClassifyFn,
): Tool {
  return tool({
    description:
      "Classifies or scores a piece of text with the configured decision model. " +
      "`state` is the text to classify; `questions` maps each answer id to its question definition " +
      "(binary, choice or score questions). Returns `{ model, answers }` keyed by the same question ids.",
    inputSchema: zodSchema(
      z.object({
        state: z.string().describe("Text to classify or evaluate"),
        questions: z.record(z.string(), z.unknown()).describe("Question id to question definition"),
      }),
    ),
    execute: async (
      input: { state: string; questions: Record<string, unknown> },
      options?: { abortSignal?: AbortSignal },
    ) =>
      gated("classify", ctx, input, () =>
        classify({ state: input.state, questions: input.questions }, options?.abortSignal),
      ),
  } as never) as unknown as Tool;
}
