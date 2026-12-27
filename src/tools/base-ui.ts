import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { VISTA_RULES, validateView, viewFormat } from "../view/rules.js";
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
        "Delivers an inline widget in the current chat: a card for anything easier to understand, use or handle as HTML than as prose, including what is easier to see than to explain, has more structure than a short message can carry, or holds several pieces to copy such as a thread of posts or variants. A card that only wraps one short sentence is not a widget; beyond that floor, when in doubt between a message and a widget, choose the widget. Make it a finished, high-quality card with clear hierarchy, careful typography and spacing, legible contrast and both themes, never a rough box. " +
        "Read the design and interaction contract with rules before composing, starting with action=rules on the first widget; then use show to deliver a complete themed HTML fragment with CSS and JavaScript, or a standalone SVG, that runs in the isolated widget sandbox. " +
        "Local controls explore the supplied data without another turn. Buttons and forms can send a clearly described follow-up message. " +
        "If the rules are missing from the current context, show returns them without delivering. Check the result before retrying.",
      inputSchema: zodSchema(
        z.object({
          action: z.enum(["rules", "show"]).describe("rules: load the design rules. show: draw the widget."),
          title: z.string().min(1).max(120).optional().describe("Short widget title (action=show)"),
          code: z.string().min(1).max(200_000).optional().describe("Complete HTML or SVG (action=show)"),
        }),
      ),
      execute: (input: { action: "rules" | "show"; title?: string; code?: string }) =>
        gated("widget", ctx, input, async () => {
          const run = currentRunScope();
          if (input.action === "rules") {
            return { action: "rules", rules: VISTA_RULES };
          }
          // The rules count when they are in what the model receives now: they may come from an
          // earlier call in this same context or from the error that returned them.
          if (!run?.viewRulesInContext) {
            return {
              action: "show",
              ok: false,
              error: "Missing rules: read them and show the widget again.",
              rules: VISTA_RULES,
            };
          }
          const title = (input.title ?? "").trim();
          const code = input.code ?? "";
          const reason = validateView({ title, code });
          if (reason !== undefined) return { action: "show", ok: false, error: reason };
          const ref = run?.viewRef ?? ctx.viewRef;
          if (ref?.fn === undefined) return { action: "show", ok: false, error: "This channel cannot show widgets." };
          await ref.fn({ title, code, format: viewFormat(code) });
          return { action: "show", ok: true, title };
        }),
  });

  return { clarify, widget };
}
