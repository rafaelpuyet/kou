// The short conversation of the first run: it proposes the sessions to start with and creates nothing.
// Its transcript stays under an agent of its own, outside the person's sessions.
import { stepCountIs, tool, zodSchema } from "ai";
import type { ModelMessage } from "ai";
import { SetupSessionSchema, type SetupMessage, type SetupProposal } from "@kou/protocol";
import { z } from "zod";
import { withFallback } from "../llm/fallback.js";
import { runOnce } from "../llm/loop.js";
import type { ResolvedModel } from "../llm/model-profiles.js";
import type { ProviderResult } from "../llm/provider.js";
import { appendMessages, loadTranscript } from "../session/store.js";
import { withProviderSessionKey, withUsageOrigin } from "../tools/run-scope.js";

const TRANSCRIPT = "setup";
const PROPOSAL = "proposal";
const MAX_SESSIONS = 8;
/** The app waits for the reply in one request, and a tunnel cuts it soon after this. */
const REPLY_TIMEOUT_MS = 90_000;

const SYSTEM = `You are Kou, a personal agent, talking for the first time with the person who just installed you. The app has already greeted them and asked what they want you for. This conversation has one purpose: agreeing on the chat sessions they start with. Afterwards they keep talking with you there.

A session is a chat about one subject that stays separate from the others. All of them share the same memory, skills and tools, so a session is worth having when its conversation would get in the way of another one, not to classify every area of a person's life or business. Starting small works best: one session for each subject they are really going to use now, which is usually one and sometimes two. Splitting later is easy, and use shows where it is needed better than a plan does. When someone asks for more, or for other names, that is their decision and you follow it.

As soon as you know enough for a sensible start, call propose_sessions; what they already said is often enough, and one short question is better than a questionnaire. The app shows the proposal under your message with a button to accept it, and accepting is what creates the sessions, so speak of them as a proposal and, when they agree, point them to that button. Call it again with the complete list whenever something changes. Give each session a short, natural name and a context with everything useful they told you about that subject, written so that it can continue there without asking again. Include only what they said.

Together with the proposal, explain in a sentence or two why it starts that way. Write in the person's language, warm, brief and in plain words, for someone who may not be technical. Routines, integrations and other settings come later, inside the sessions: if they mention one, keep it in the context of the session it belongs to.`;

const ProposalInput = z.object({
  reason: z.string().describe("Why these sessions, in one or two sentences for the person"),
  sessions: z.array(z.object({
    name: z.string().describe("Short name, 60 characters at most"),
    context: z.string().describe("What this session has to know from the start"),
  })).describe("The complete proposal, replacing any earlier one"),
});

function proposalFrom(input: unknown): SetupProposal | undefined {
  const parsed = ProposalInput.safeParse(input);
  if (!parsed.success) return undefined;
  const sessions = parsed.data.sessions
    .flatMap((session) => SetupSessionSchema.safeParse(session).data ?? [])
    .slice(0, MAX_SESSIONS);
  return sessions.length === 0 ? undefined : { reason: parsed.data.reason.trim(), sessions };
}

export async function readSetupChat(dataDir: string): Promise<{ messages: SetupMessage[]; proposal: SetupProposal | null }> {
  const rows = await loadTranscript(dataDir, TRANSCRIPT);
  const last = rows.filter((row) => row.name === PROPOSAL).at(-1);
  return {
    messages: rows.flatMap(({ role, content, at = "", name }) =>
      name !== PROPOSAL && (role === "user" || role === "assistant") ? [{ role, text: content, at }] : []),
    proposal: last === undefined ? null : (JSON.parse(last.content) as SetupProposal),
  };
}

interface SetupAgentDeps {
  dataDir: string;
  resolveModel: () => ResolvedModel;
  createProviderFor: (ref: string) => Pick<ProviderResult, "model">;
}

/** Answers one message. The message and its reply are stored together, so a failed one can be sent again. */
export async function replyInSetup({ dataDir, resolveModel, createProviderFor }: SetupAgentDeps, text: string): Promise<void> {
  const { messages, proposal } = await readSetupChat(dataDir);
  const sentAt = new Date().toISOString();
  const current = proposal === null ? "" : `\n\n<current_proposal>${JSON.stringify(proposal.sessions)}</current_proposal>`;
  const history: ModelMessage[] = [
    ...messages.map((message) => ({ role: message.role, content: message.text })),
    { role: "user", content: `${text}${current}` },
  ];
  const chosen = resolveModel();
  if (chosen.modelError !== undefined) throw new Error(chosen.modelError);
  const signal = AbortSignal.timeout(REPLY_TIMEOUT_MS);
  const { result } = await withProviderSessionKey(TRANSCRIPT, () => withUsageOrigin("system", () => withFallback({
    primary: chosen.model,
    ...(chosen.fallback !== "" ? { fallback: chosen.fallback } : {}),
    signal,
    run: (model) => runOnce({
      model: createProviderFor(model).model,
      system: SYSTEM,
      messages: history,
      tools: { propose_sessions: tool({ description: "Shows the person the sessions you propose to start with.", inputSchema: zodSchema(ProposalInput) }) },
      stopWhen: stepCountIs(1),
      abortSignal: signal,
    }),
  })));
  const proposed = proposalFrom(result.toolCalls.filter((call) => call.toolName === "propose_sessions").at(-1)?.input);
  const reply = result.text.trim() || proposed?.reason || "";
  if (reply === "") throw new Error("the provider replied empty");
  const at = new Date().toISOString();
  await appendMessages(dataDir, TRANSCRIPT, [
    { role: "user", content: text, at: sentAt },
    { role: "assistant", content: reply, at },
    ...(proposed === undefined ? [] : [{ role: "assistant" as const, name: PROPOSAL, content: JSON.stringify(proposed), at }]),
  ]);
}
