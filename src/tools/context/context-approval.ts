import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { log, redact } from "../../logger.js";
import { currentBoundCall } from "../../llm/loop-bounds.js";
import type { ApprovalAnswer, PolicyVerdict } from "../policy.js";
import { APPROVAL_UNAVAILABLE_REASON } from "../policy.js";
import { ToolBlockedError } from "../gate.js";
import { assertTurnOpen, currentRunScope } from "../run-scope.js";
import { materializeImages } from "../images.js";
import type { PreApprovalRequest, ToolContext } from "./context-types.js";
import { markUntrusted, rawToolResults } from "./context-untrusted.js";

const NON_APPROVAL_REASONS = {
  no: "denied by user",
  expired: "The approval request expired without an answer",
  unavailable: "No approver was available",
  interrupted: "The approval request was interrupted",
  unrecognized: "The approval response was not recognized",
};

function approvalContext(ctx: ToolContext): string {
  return createHash("sha256").update(JSON.stringify([
    resolve(ctx.dataDir), process.cwd(), ctx.writableRoots ?? [], ctx.readableRoots ?? [],
    ctx.memoryDir, ctx.skillsDir, ctx.workdirRoot, ctx.agentId,
  ])).digest("hex");
}

function jsonArgs(args: unknown): unknown {
  return JSON.parse(JSON.stringify(args) ?? "null");
}

type Shown = Pick<PreApprovalRequest, "shown" | "about" | "vault">;
type BlockApproval = (status: ToolBlockedError["status"], reason: string) => Promise<never>;

async function approvalAnswer(name: string, ctx: ToolContext, args: unknown, verdict: PolicyVerdict, block: BlockApproval, { shown, about, vault }: Shown): Promise<ApprovalAnswer> {
  const scope = currentRunScope();
  const resumed = scope?.resumedApproval;
  const approver = scope?.approver ?? ctx.approver;
  if (ctx.nonInteractive === true || scope?.nonInteractive === true) {
    return block("no-response", APPROVAL_UNAVAILABLE_REASON);
  }

  if (resumed !== undefined) {
    if (resumed.used || resumed.tool !== name || resumed.context !== approvalContext(ctx) ||
        !isDeepStrictEqual(resumed.args, jsonArgs(args))) {
      return block("no-response", "The tool context changed since the approval was requested");
    }
    resumed.used = true;
    return resumed.answer;
  }
  if (approver === undefined) return block("no-response", NON_APPROVAL_REASONS.unavailable);
  await ctx.policy.audit({ tool: name, decision: "deny", mode: "ask", reason: verdict.reason, args }).catch((err: unknown) => {
    log.warn(`[approval] could not audit pending tool "${name}": ${String(err)}`);
  });
  log.info(`[approval] pending: tool="${name}" (${verdict.reason})`);
  const recovery = scope?.toolCall === undefined ? undefined : {
    call: scope.toolCall, sessionId: scope.sessionId, context: approvalContext(ctx),
  };
  try {
    const ask = () => approver({
      tool: name,
      args,
      ...(shown !== undefined ? { shown } : {}),
      ...(about !== undefined ? { about } : {}),
      ...(vault !== undefined ? { vault } : {}),
      reason: verdict.reason,
      ...(verdict.reasonCode !== undefined ? { reasonCode: verdict.reasonCode } : {}),
      ...(verdict.reasonParams !== undefined ? { reasonParams: verdict.reasonParams } : {}),
      recovery,
    });
    return await (currentBoundCall()?.untimed(ask) ?? ask());
  } catch (err) {
    const detail = redact(err instanceof Error ? err.message : String(err));
    return block("no-response", `The approval request could not be delivered (${detail})`);
  }
}

export async function gated<T>(
  name: string,
  ctx: ToolContext,
  args: unknown,
  fn: () => Promise<T>,
  validation?: { path?: () => void | Promise<void> } & Shown,
): Promise<T> {
  // Spill any inline image so raw base64 never reaches the model.
  assertTurnOpen(name, args);
  const run = async (): Promise<any> => {
    assertTurnOpen(name, args);
    await validate();
    const value = await materializeImages(ctx.dataDir, await fn());
    return rawToolResults.getStore() === true ? value : markUntrusted(name, value);
  };
  const scope = currentRunScope();
  const resumed = scope?.resumedApproval;
  const block = async (status: ToolBlockedError["status"], reason: string): Promise<never> => {
    await ctx.policy.audit({ tool: name, decision: "deny", mode: status === "policy-blocked" ? "blocked" : "ask", reason, args }).catch((err: unknown) => {
      log.warn(`[approval] could not audit blocked tool "${name}": ${String(err)}`);
    });
    throw new ToolBlockedError(status, name, reason);
  };
  const validate = async (): Promise<void> => {
    if (validation?.path === undefined) return;
    try {
      await validation.path();
    } catch (error) {
      await block("policy-blocked", error instanceof Error ? error.message : String(error));
    }
  };
  const cut = (): boolean => scope?.signal?.aborted === true || currentBoundCall()?.signal.aborted === true;
  await validate();

  // Internal ungated contexts must never bypass MCP runtime access rules.
  const internal = ctx.ungated === true && resumed === undefined && name.trim() !== "mcp";
  if (internal && validation === undefined) return run();
  let verdict = ctx.policy.check(name, args);
  if (verdict.mode === "blocked") return block("policy-blocked", verdict.reason);
  if ((verdict.decision === "allow" || internal) && resumed === undefined) {
    await ctx.policy.audit({ tool: name, decision: "allow", mode: "auto", reason: internal ? "internal tool context" : verdict.reason, args });
    return run();
  }

  const answer = await approvalAnswer(name, ctx, args, verdict, block, validation ?? {});
  if (answer !== "once") {
    const reason = NON_APPROVAL_REASONS[answer] ?? NON_APPROVAL_REASONS.unrecognized;
    return block(answer === "no" ? "user-denied" : "no-response", reason);
  }
  if (cut()) return block("no-response", NON_APPROVAL_REASONS.interrupted);
  await validate();
  verdict = ctx.policy.check(name, args);
  if (verdict.mode === "blocked") return block("policy-blocked", verdict.reason);

  await ctx.policy.audit({ tool: name, decision: "allow", mode: "ask", reason: "approved once by user", args });
  if (cut()) return block("no-response", NON_APPROVAL_REASONS.interrupted);
  return run();
}
