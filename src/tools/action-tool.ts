import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import type { z } from "zod";

/**
 * One tool in front of several verbs. The verbs keep their own schema, gating and
 * policy names; this wrapper only chooses one from `action` and passes the fields
 * that verb expects.
 */
export function actionTool(options: {
  description: string;
  schema: z.ZodTypeAny;
  actions: Record<string, Tool | undefined>;
  args: (input: Record<string, unknown>) => Record<string, unknown>;
}): Tool {
  return tool({
    description: options.description,
    inputSchema: zodSchema(options.schema),
    execute: async (input: Record<string, unknown>, runOptions: unknown) => {
      const action = String(input.action ?? "");
      const target = options.actions[action];
      if (target === undefined) throw new Error(`unknown action: ${action}`);
      const execute = (target as unknown as { execute?: (args: unknown, opts: unknown) => Promise<unknown> }).execute;
      if (typeof execute !== "function") throw new Error(`action ${action} is not available`);
      return execute(options.args(input), runOptions);
    },
  } as never) as unknown as Tool;
}
