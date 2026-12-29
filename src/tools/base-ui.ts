import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { OWN_CARD, viewFormat } from "../view/rules.js";
import { NO_PERSON_NOTE } from "./ask-user.js";
import { CLARIFY_IN_CALL } from "../gateway/call/call-mode.js";
import { currentRunScope } from "./run-scope.js";
import { gated } from "./context/context-approval.js";
import type { ToolContext } from "./context/context-types.js";

export function createUiTools(ctx: ToolContext): { clarify: Tool; widget: Tool } {
  const field = z.strictObject({
    question: z.string().trim().min(1).max(500),
    options: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
  });
  const clarification = z.strictObject({ questions: z.array(field).min(1).max(5) });
  const clarify = tool({
    description: "Ask one to five questions together when only the user can provide the answers. One request per chat may be pending. Continue independent work, defer dependent actions until the answers arrive and finish the turn if nothing else remains.",
    inputSchema: zodSchema(clarification),
    execute: async (input: z.infer<typeof clarification>, options?: { abortSignal?: AbortSignal }) => {
      // It stays in the tool list, so a call does not change the cached prefix.
      if (currentRunScope()?.voice?.live) return { ok: false, error: CLARIFY_IN_CALL };
      return gated("clarify", ctx, input, async () => {
        const { questions } = clarification.parse(input);
        const first = questions[0]!;
        const request = questions.length === 1 ? first : { ...first, questions };
        const ask = currentRunScope()?.askRef ?? ctx.askRef;
        if (!ask?.fn) return { ...request, status: "no-person", note: NO_PERSON_NOTE };
        const outcome = await ask.fn(request, options?.abortSignal);
        ask.used = true;
        return { ...request, ...outcome };
      });
    },
  });

  const widget = tool({
    description:
      "Shows an inline widget in the current chat for what is understood faster by looking at it or handling it. " +
      "You write the brief and a designer with no access to this conversation draws it: visual, interactive, in both themes and for a narrow screen. " +
      "Give it the question the person has and its answer, every fact, figure and text it may show, already checked and calculated, with units and dates, " +
      "the https addresses of real photos when they exist, what the person may want to change or explore, and any button that should send you a message. " +
      "It uses nothing that is not in the brief. Write it in the person's language and say what matters, not how it should look. " +
      "It is shown as soon as it is ready and its HTML comes back to you. If it could not be drawn, answer with text.",
    inputSchema: zodSchema(
      z.object({
        title: z.string().trim().min(1).max(120).describe("Short title, in the person's language"),
        brief: z.string().trim().min(1).max(60_000).describe("Everything the widget needs, complete and exact"),
      }),
    ),
    execute: ({ title, brief }: { title: string; brief: string }, options?: { abortSignal?: AbortSignal }) =>
      // The saved permission for this tool names its action "show".
      gated("widget", ctx, { action: "show", title, brief }, async () => {
        const ref = currentRunScope()?.viewRef ?? ctx.viewRef;
        if (ref?.fn === undefined) return { ok: false, error: "This channel cannot show widgets." };
        const code = await ctx.designer?.widget(title, brief, options?.abortSignal);
        if (code == null) return { ok: false, error: "The widget could not be drawn. Answer with text." };
        await ref.fn({ title, code: OWN_CARD + code, format: viewFormat(code) });
        return { ok: true, title, html: code };
      }),
  });

  return { clarify, widget };
}
