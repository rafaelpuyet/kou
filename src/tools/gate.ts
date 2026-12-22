// Single policy gate: check + audit fail-closed + execute. Shared by the memory,
// skills and routine lanes; interactive tools go through `gated()` instead.
import { APPROVAL_UNAVAILABLE_REASON } from "./policy.js";
import type { Policy, PolicyVerdict } from "./policy.js";

type BlockStatus = "policy-blocked" | "user-denied" | "no-response";

export class ToolBlockedError extends Error {
  constructor(
    readonly status: BlockStatus,
    tool: string,
    readonly reason: string,
  ) {
    const messages = {
      "policy-blocked": `policy deny (${tool}): ${reason}. Blocked by policy. This action cannot be approved.`,
      "user-denied": `approval denied (${tool}): The person said no. This action is closed across all tools.`,
      "no-response": `no approval response (${tool}): ${reason}. This action remains pending across all tools.`,
    };
    super(messages[status]);
    this.name = "ToolBlockedError";
  }
}

export async function policyGate<T>(
  policy: Policy,
  toolName: string,
  args: unknown,
  fn: (verdict: PolicyVerdict) => Promise<T>,
): Promise<T> {
  let verdict = policy.check(toolName, args);
  try {
    await policy.audit({ tool: toolName, decision: verdict.decision, mode: verdict.mode, reason: verdict.reason, args });
  } catch (err) {
    // Fail-closed: an unaudited call is denied rather than run.
    verdict = {
      decision: "deny",
      mode: "blocked",
      reason: `audit failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (verdict.mode === "blocked") throw new ToolBlockedError("policy-blocked", toolName, verdict.reason);
  if (verdict.mode === "ask") throw new ToolBlockedError("no-response", toolName, APPROVAL_UNAVAILABLE_REASON);
  return fn(verdict);
}
