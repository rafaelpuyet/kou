// Resuming an interrupted model run: the last request messages plus any tool calls that
// started without a recorded result. Shared by routines, chat turns and subagents.
import type { ModelMessage } from "ai";

export interface SavedCall {
  id: string;
  name: string;
  input: unknown;
  result?: unknown;
  error?: string;
}

export const UNCERTAIN_TOOL_NOTE =
  "The run was interrupted. Check the uncertain tool's effects before deciding what to do; do not assume it failed or repeat it blindly.";

function resultOutput(call: SavedCall): Record<string, unknown> {
  if (call.error !== undefined) {
    return { type: "error-text", value: `Tool reported an error: ${call.error}. Its effects may be incomplete or unknown.` };
  }
  if (call.result === undefined) {
    return {
      type: "error-text",
      value: call.name === "send_message"
        ? "The process stopped before this tool's outcome was recorded. A message may or may not have been delivered; do not resend it blindly."
        : "The process stopped before this tool's outcome was recorded. Its effect is unknown.",
    };
  }
  return { type: "json", value: call.result };
}

/** Messages to send on resume: the saved request, plus the unanswered calls closed as uncertain. */
export function resumeMessages(base: readonly ModelMessage[], calls: readonly SavedCall[]): ModelMessage[] {
  const messages = [...base];
  if (calls.length === 0) return messages;
  messages.push({
    role: "assistant",
    content: calls.map((call) => ({
      type: "tool-call",
      toolCallId: call.id,
      toolName: call.name,
      input: call.input,
    })),
  } as ModelMessage);
  messages.push({
    role: "tool",
    content: calls.map((call) => ({
      type: "tool-result",
      toolCallId: call.id,
      toolName: call.name,
      output: resultOutput(call),
    })),
  } as ModelMessage);
  if (calls.some((call) => call.result === undefined)) {
    messages.push({ role: "user", content: UNCERTAIN_TOOL_NOTE });
  }
  return messages;
}
