import type { Tool } from "ai";
import type { ToolContext } from "./context/context-types.js";
import { gated } from "./context/context-approval.js";

export interface BoundPath {
  validate: () => void;
  real: () => string;
}

export function bindPath(check: () => string): BoundPath {
  let target: string | undefined;
  return {
    validate() {
      const next = check();
      if (target !== undefined && target !== next) throw new Error("real path changed during authorization");
      target = next;
    },
    real: () => target!,
  };
}

export function withGate(ctx: ToolContext, name: string, rawTool: Tool): Tool {
  const orig = (rawTool as unknown as { execute?: unknown }).execute;
  if (typeof orig !== "function") return rawTool;
  const fn = orig as (a: unknown, b: unknown) => Promise<unknown>;
  (rawTool as unknown as { execute: unknown }).execute = (args: unknown, opts: unknown) =>
    gated(name, ctx, args, () => fn(args, opts));
  return rawTool;
}
