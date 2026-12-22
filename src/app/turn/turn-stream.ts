// Stream collection for one model step: text, tool names and generated messages.
import type { ModelMessage } from "ai";
import type { createProvider } from "../../llm/provider.js";
import type { streamOnce } from "../../llm/loop.js";
import { toTranscriptMessage } from "../../llm/messages.js";
import type { GeneratedMessage } from "../../llm/messages.js";
import type { TranscriptMessage } from "../../session/index.js";

/** What the agent knows about a call: it speaks, it does not write, and the channel sets the voice. */
export const CALL_MODE = [
  "YOU ARE ON A VOICE CALL WITH THE OWNER.",
  "Answer the way people speak: short, natural sentences, one idea per sentence. No markdown,",
  "lists, tables, links or code blocks. Do not say 'as a model' or describe the channel.",
  "The call channel turns your text into speech by sentence: do not call `speak` or send audio.",
  "The person can interrupt by speaking; if that happens, your turn is cut and a new one starts.",
  "Say dates and times naturally when relevant. Omit internal timestamps, brackets, <system> tags, [SILENT] and tool syntax.",
  "Answer directly in natural language; no metadata, no prefixes, no closing labels.",
  "Send the spoken answer as the message; never send status updates like 'turn closed' or 'done'.",
  "You may use tools, but do not read long results, paths or dumps: summarize what matters.",
  "If they ask for something that needs a screen or a signature, say so in one sentence and move on.",
  "The conversation is kept as a transcript in the thread; no need to repeat it at the end.",
].join("\n");

export type ProviderFor = (model: string) => ReturnType<typeof createProvider>;

/** Content of one streamed step, tracked from the full stream: a failing step rejects
 * `responseMessages` and the SDK loses the finished steps, so the retry would redo work. */
interface StreamedStep {
  content: Array<Record<string, unknown>>;
  results: Array<Record<string, unknown>>;
  text: string;
}

function emptyStep(): StreamedStep {
  return { content: [], results: [], text: "" };
}

function isEmptyStep(step: StreamedStep): boolean {
  return step.content.length === 0 && step.results.length === 0 && step.text === "";
}

const TOOL_RESULT_OUTPUT_TYPES = new Set([
  "text",
  "json",
  "error-text",
  "error-json",
  "execution-denied",
]);

function isToolResultOutput(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as { type?: unknown; value?: unknown };
  if (typeof rec.type !== "string") return false;
  if (rec.type === "content") return Array.isArray(rec.value);
  return TOOL_RESULT_OUTPUT_TYPES.has(rec.type);
}

function toolResultOutput(output: unknown): Record<string, unknown> {
  if (typeof output === "string") return { type: "text", value: output };
  if (output instanceof Error) return { type: "text", value: output.message };
  if (output === undefined) return { type: "text", value: "" };
  // A tool whose `toModelOutput` already produced content parts is passed through untouched.
  if (isToolResultOutput(output)) return output;
  return { type: "json", value: output };
}

/** Tool calls left without a result are dropped: the provider rejects an unanswered one. */
function stepMessages(step: StreamedStep): ModelMessage[] {
  const content = [...step.content];
  if (step.text !== "") content.push({ type: "text", text: step.text });
  const resultIds = new Set(step.results.map((r) => String(r["toolCallId"] ?? "")));
  const keptContent = content.filter(
    (part) => part["type"] !== "tool-call" || resultIds.has(String(part["toolCallId"] ?? "")),
  );
  const callIds = new Set(
    keptContent.filter((part) => part["type"] === "tool-call").map((part) => String(part["toolCallId"] ?? "")),
  );
  const keptResults = step.results.filter((r) => callIds.has(String(r["toolCallId"] ?? "")));
  const out: ModelMessage[] = [];
  if (keptContent.length > 0) out.push({ role: "assistant", content: keptContent } as unknown as ModelMessage);
  if (keptResults.length > 0) out.push({ role: "tool", content: keptResults } as unknown as ModelMessage);
  return out;
}

/** Consumes the stream once: text, tool names and generated messages for the history. */
export async function collectStream(
  result: Awaited<ReturnType<typeof streamOnce>>,
  onTextDelta?: (delta: string) => void,
  onToolInputDelta?: (toolName: string, delta: string, id: string) => void,
  onToolError?: (toolName: string, error: unknown) => void,
  onToolCall?: () => void,
  onActivity?: () => void,
): Promise<{
  text: string;
  used: string[];
  generated: ModelMessage[];
  messages: TranscriptMessage[];
  /** First provider/stream error seen: ai-sdk emits error parts instead of throwing. */
  error: unknown;
  /** The last step produced a tool call: a `length` cut with it is a cut tool call, not prose. */
  lastStepToolActivity: boolean;
  lastStepOutputTokens: number | undefined;
  totalOutputTokens: number;
}> {
  let text = "";
  const used: string[] = [];
  let error: unknown = null;
  let stepToolActivity = false;
  let lastStepToolActivity = false;
  let lastStepOutputTokens: number | undefined;
  let totalOutputTokens = 0;
  // Steps seen on the full stream; used only if `responseMessages` rejects.
  const observed: StreamedStep[] = [];
  const toolNames = new Map<string, string>();
  let current = emptyStep();
  try {
    for await (const part of result.stream) {
      onActivity?.();
      const p = part as {
        type: string;
        text?: string;
        toolName?: string;
        toolCallId?: string;
        id?: string;
        delta?: string;
        input?: unknown;
        output?: unknown;
        error?: unknown;
        usage?: { outputTokens?: number };
      };
      if (p.type === "text-delta" && typeof p.text === "string") {
        text += p.text;
        current.text += p.text;
        onTextDelta?.(p.text);
      } else if (p.type === "tool-call" && typeof p.toolName === "string") {
        onToolCall?.();
        stepToolActivity = true;
        if (!used.includes(p.toolName)) used.push(p.toolName);
        if (current.text !== "") {
          current.content.push({ type: "text", text: current.text });
          current.text = "";
        }
        current.content.push({
          type: "tool-call",
          toolCallId: p.toolCallId ?? "",
          toolName: p.toolName,
          input: p.input,
        });
      } else if (p.type === "tool-result" || p.type === "tool-error") {
        const failed = p.type === "tool-error";
        const toolName = p.toolName ?? "";
        if (failed) onToolError?.(toolName, p.error);
        current.results.push({
          type: "tool-result",
          toolCallId: p.toolCallId ?? "",
          toolName,
          output: failed
            ? { type: "error-text", value: p.error instanceof Error ? p.error.message : String(p.error) }
            : toolResultOutput(p.output),
        });
      } else if (p.type === "tool-input-start") {
        stepToolActivity = true;
        if (typeof p.id === "string" && typeof p.toolName === "string") toolNames.set(p.id, p.toolName);
      } else if (p.type === "tool-input-delta" && typeof p.id === "string" && typeof p.delta === "string") {
        const toolName = toolNames.get(p.id);
        if (toolName !== undefined) onToolInputDelta?.(toolName, p.delta, p.id);
      } else if (p.type === "start-step") {
        stepToolActivity = false;
        if (!isEmptyStep(current)) observed.push(current);
        current = emptyStep();
      } else if (p.type === "finish-step") {
        lastStepToolActivity = stepToolActivity;
        lastStepOutputTokens = p.usage?.outputTokens;
        if (typeof p.usage?.outputTokens === "number") totalOutputTokens += p.usage.outputTokens;
        if (!isEmptyStep(current)) observed.push(current);
        current = emptyStep();
      } else if (p.type === "error" && error === null) error = p.error ?? new Error("stream error");
    }
  } catch (err) {
    error = error ?? err;
  }
  let generated: ModelMessage[] = [];
  let messages: TranscriptMessage[] = [];
  try {
    generated = await result.responseMessages;
  } catch (err) {
    error = error ?? err;
    generated = [];
  }
  // `responseMessages` is authoritative when it resolved; otherwise the rebuilt steps carry
  // the work the retry must not repeat.
  const all =
    generated.length > 0
      ? [...generated, ...stepMessages(current)]
      : [...observed, ...(isEmptyStep(current) ? [] : [current])].flatMap(stepMessages);
  messages = all.map((msg) => toTranscriptMessage(msg as unknown as GeneratedMessage));
  return { text, used, generated: all, messages, error, lastStepToolActivity, lastStepOutputTokens, totalOutputTokens };
}
