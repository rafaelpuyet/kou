import { asSchema, type Tool, type ToolSet } from "ai";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { isSilentToolProgress, toolProgress } from "../../agent/tool-preview.js";
import { CHAT_SESSION_ID } from "../../app/config.js";
import { boundTools, resolveLoopTimeout } from "../../llm/loop.js";
import { toTranscriptMessage } from "../../llm/messages.js";
import { redact } from "../../logger.js";
import type { TranscriptMessage } from "../../session/store.js";
import { ToolBlockedError } from "../../tools/gate.js";
import type { Policy } from "../../tools/policy.js";
import { currentRunScope, type ResumedApproval, withRunScope } from "../../tools/run-scope.js";
import type { Gateway, LoopContext } from "../gateway.js";
import type { PushChannel } from "./channel.js";
import type { PushApproval } from "./queue.js";

export function captureApprovalTools(tools: ToolSet): ToolSet {
  return Object.fromEntries(Object.entries(tools).map(([name, definition]) => {
    const execute = definition.execute;
    if (execute === undefined) return [name, definition];
    const wrapped: Tool = {
      ...definition,
      execute(input, options) {
        const scope = currentRunScope();
        if (scope?.approver === undefined) return execute(input, options);
        return withRunScope(
          { ...scope, toolCall: { name, input } },
          () => execute(input, options),
        );
      },
    };
    return [name, wrapped];
  }));
}

function needsLiveContext(event: PushApproval): boolean {
  const action = (event.args as { action?: unknown } | null)?.action;
  if (event.tool === "browser") return action !== "open" && action !== "search";
  if (event.tool === "process_manage") return action !== "list";
  return event.tool === "vault";
}

async function validateInput(definition: Tool, input: unknown): Promise<void> {
  const schema = asSchema(definition.inputSchema);
  if (schema.validate !== undefined) {
    const checked = await schema.validate(input);
    if (checked.success) return;
  } else {
    const validator = new AjvJsonSchemaValidator();
    if (validator.getValidator(await schema.jsonSchema)(input).valid) return;
  }
  throw new Error("Saved tool arguments are invalid for the current tool");
}

interface RecoveryOptions {
  channel: PushChannel;
  gateway: Gateway;
  policy: Policy;
  tools: ToolSet;
  recordTurn: (messages: TranscriptMessage[], sessionId: string) => Promise<unknown>;
}

function toolExchange(
  callPart: { toolName: string; toolCallId: string },
  input: unknown,
  output: { type: string; value: unknown },
): TranscriptMessage[] {
  return [
    toTranscriptMessage({ role: "assistant", content: [{ type: "tool-call", ...callPart, input }] }),
    toTranscriptMessage({ role: "tool", content: [{ type: "tool-result", ...callPart, output }] }),
  ];
}

export function configureApprovalRecovery(opts: RecoveryOptions): void {
  const { channel, gateway, policy } = opts;
  channel.configureApprovalRecovery(async (event) => {
    const { tool, args, recovery, requestId } = event;
    if (tool === undefined || recovery === undefined) throw new Error("The saved approval is missing its tool call");
    const { call, context } = recovery;
    const sessionId = recovery.sessionId ?? CHAT_SESSION_ID;
    const bounded = boundTools(opts.tools, resolveLoopTimeout().toolMs)!;
    const definition = Object.hasOwn(bounded, call.name) ? bounded[call.name] : undefined;
    if (definition === undefined || definition.execute === undefined) {
      throw new Error(`Tool "${call.name}" is no longer available`);
    }
    const execute = definition.execute;
    if (needsLiveContext(event)) {
      throw new Error("The tool context changed since the approval was requested");
    }
    await validateInput(definition, call.input);

    const callPart = { toolName: call.name, toolCallId: requestId };
    return async (answer) => {
      if (answer === "no") {
        const blocked = new ToolBlockedError("user-denied", tool, "denied by user");
        await policy.audit({ tool, args, decision: "deny", mode: "ask", reason: blocked.reason });
        await opts.recordTurn(toolExchange(callPart, call.input, { type: "error-text", value: blocked.message }), sessionId);
        return;
      }
      await gateway.schedule({
        id: requestId,
        channel: channel.name,
        user: "owner",
        sessionId,
        name: "approval",
        text: `The result of the approved tool call ${requestId} is in the conversation. Continue from that result without repeating the call.`,
      }, async (ctx) => {
        const resumedApproval = { tool, args, context, answer, used: false };
        ctx.onPhase?.("tool", call.name);
        const output = await runApprovedTool(execute, call.input, ctx, resumedApproval, requestId)
          .catch(async (err: unknown) => {
            const detail = redact(err instanceof Error ? err.message : String(err));
            await channel.send({
              user: ctx.user,
              channel: channel.name,
              sessionId,
              notice: true,
              text: `Approval ${requestId}: ${detail}`,
              noticeCode: "approval.failed",
              noticeParams: { requestId, reason: "tool-failed" },
            });
            return { type: "error-text", value: detail };
          });
        if (!isSilentToolProgress(call.name)) {
          ctx.onProgress?.(toolProgress(call.name, call.input, output.type === "json" ? output.value : undefined));
        }
        return toolExchange(callPart, call.input, output);
      });
    };
  });
}

async function runApprovedTool(
  execute: NonNullable<Tool["execute"]>,
  input: unknown,
  ctx: LoopContext,
  approval: ResumedApproval,
  requestId: string,
): Promise<{ type: "json"; value: unknown }> {
  if (ctx.signal.aborted) throw ctx.signal.reason;
  const value = await withRunScope({
    sendRef: { used: false, silent: false, fn: ctx.deliver, bubbles: ctx.deliverBubbles },
    askRef: { fn: ctx.ask },
    reactRef: { fn: ctx.react },
    sessionId: ctx.sessionId ?? CHAT_SESSION_ID,
    signal: ctx.signal,
    resumedApproval: approval,
  }, async () => {
    const result = await execute(input, { toolCallId: requestId, messages: [], abortSignal: ctx.signal, context: undefined });
    if (typeof result?.[Symbol.asyncIterator] !== "function") return result;
    let final: unknown;
    for await (const update of result) final = update;
    return final;
  });
  if (!approval.used) throw new Error("The tool did not reach the approval gate");
  return { type: "json", value: value ?? null };
}
