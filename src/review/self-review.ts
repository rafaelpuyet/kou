// Background self-improvement: a fork reviews recent conversation
// using its own system prompt and directly saves memory and skills.
// Three triggers (first one fires): user messages, tool calls, output tokens.
import { stepCountIs } from "ai";
import type { LanguageModel, ToolSet } from "ai";
import { basename, isAbsolute, relative } from "node:path";
import { runOnce } from "../llm/loop.js";
import { backgroundEvidence } from "../llm/messages.js";
import type { TranscriptMessage } from "../session/store.js";

// ── thresholds ──────────────────────────────────────────────────────────────

export const REVIEW_THRESHOLD_USER_MESSAGES = 10;
export const REVIEW_THRESHOLD_TOOL_CALLS = 30;
export const REVIEW_THRESHOLD_OUTPUT_TOKENS = 30_000;

// ── cadence tracker ─────────────────────────────────────────────────────────

/** Tracks three counters since the last review; the first threshold hit fires. */
export class ReviewCadence {
  userMessages = 0;
  toolCalls = 0;
  outputTokens = 0;

  private readonly thresholds: {
    userMessages: number;
    toolCalls: number;
    outputTokens: number;
  };

  constructor(thresholds?: Partial<{ userMessages: number; toolCalls: number; outputTokens: number }>) {
    this.thresholds = {
      userMessages: thresholds?.userMessages ?? REVIEW_THRESHOLD_USER_MESSAGES,
      toolCalls: thresholds?.toolCalls ?? REVIEW_THRESHOLD_TOOL_CALLS,
      outputTokens: thresholds?.outputTokens ?? REVIEW_THRESHOLD_OUTPUT_TOKENS,
    };
  }

  /** Feed a completed turn's messages. Returns true when the review should fire. */
  ingest(messages: Array<{ role: string; name?: string }>): boolean {
    for (const m of messages) {
      if (m.role === "user" && (m.name === undefined || m.name === "")) this.userMessages++;
      if (m.role === "tool") this.toolCalls++;
    }
    return this.shouldFire();
  }

  /** Add output tokens from a turn (call after the turn completes). */
  addOutputTokens(n: number): void {
    if (Number.isFinite(n) && n > 0) this.outputTokens += n;
  }

  shouldFire(): boolean {
    const t = this.thresholds;
    return (
      (t.userMessages > 0 && this.userMessages >= t.userMessages) ||
      (t.toolCalls > 0 && this.toolCalls >= t.toolCalls) ||
      (t.outputTokens > 0 && this.outputTokens >= t.outputTokens)
    );
  }

  /** Which trigger fired (for logging). */
  firedBy(): string {
    const t = this.thresholds;
    if (t.userMessages > 0 && this.userMessages >= t.userMessages) return `${this.userMessages} user messages`;
    if (t.toolCalls > 0 && this.toolCalls >= t.toolCalls) return `${this.toolCalls} tool calls`;
    if (t.outputTokens > 0 && this.outputTokens >= t.outputTokens) return `${this.outputTokens} output tokens`;
    return "unknown";
  }

  reset(): void {
    this.userMessages = 0;
    this.toolCalls = 0;
    this.outputTokens = 0;
  }
}

// ── helpers (kept for backward compat with review.ts) ───────────────────────

/** Counts only the user's messages. Synthetic turns (injected `user` turns)
 * carry a `name`; they must not inflate the review cadence. */
export function countUserMessages(messages: Array<{ role: string; name?: string }>): number {
  let count = 0;
  for (const m of messages) {
    if (m.role !== "user") continue;
    if (m.name !== undefined && m.name !== "") continue;
    count++;
  }
  return count;
}

export function lastUserMessages(msgs: TranscriptMessage[], n: number): TranscriptMessage[] {
  let count = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user" && !msgs[i]?.name) {
      count++;
      if (count >= Math.max(1, Math.floor(n))) return msgs.slice(i);
    }
  }
  return msgs.slice();
}

// ── reviewer prompt & runner ────────────────────────────────────────────────

export function buildReviewerSystem(opts: { memoryDir: string; skillsDirs: string[] }): string {
  return `# You are the reviewer

You reread, in the background, a stretch of work that already happened, to find what should not have to be learned twice: a correction the person had to make, a preference they stated, a method that was seen to work. What they had to ask for more than once and the mistakes that the next run could repeat come first. Pending work is not yours. It stays with the assistant and its workers.

Many stretches teach nothing new, and saying so is a good review. Before saving a lesson, see whether the assistant already applied it or it is already written with other words. What you save will be read by runs that did not see this conversation and will believe it, so a wrong lesson costs more than a missing one.

## What the evidence allows you to say

The decisions are in the person's own words. What the assistant said, what a tool returned or what a subagent reported shows what happened and not what they want. Read what surrounds each phrase, including what came later, because an exception for today sounds a lot like a rule. A single clear instruction about how they always want something is enough. A repeated behaviour may belong to one situation, and then the lesson keeps that condition. A motive that nobody stated, or something that did not happen, says nothing about who they are. If they asked you to forget something, it stays forgotten even when it appears in an older part.

When the evidence is enough, make the smallest useful correction now. When a missing fact could reverse it, change nothing and leave the question in your report, with the cases you saw and what would settle it. Dreaming sees more days than you and can follow it.

## Where each thing goes

A stable fact about the person goes in USER.md, one about the environment in MEMORY.md, and what is longer in a note linked from them. If the fact belongs to somebody or something that has a record, it lives there. Passing states go only in the journal account. Search first, because one updated note is worth more than two that disagree. When something new replaces something old, the current fact stays, with its date (DD-MM-YYYY). If it is not clear which one holds, leave it and report it. Open the raw note before changing it and pass its version to the write action, so you do not erase what somebody else wrote meanwhile, and keep its wikilinks. The profile notes have little room.

How they speak in the chat goes in one line of USER.md: their country and dialect, how they address the assistant, and a few words and turns copied from their own messages. The assistant's messages are not a sample of it.

How they write to others is learned from real samples: what they sent to others, or a text of the assistant that they corrected. Each medium, such as email, messages or customer replies, has its style note, with the habits seen, how much evidence each one has, what changes between contacts and two or three short real lines without private details. It is linked from USER.md. How they want the assistant to talk to them goes in USER.md itself.

A method goes in a skill when it was seen to work and will be useful again. A call that returned no error does not prove a method, and what was done once is not a kind of work. Extend the case that already covers the situation. A new skill is for a kind of work that none carries. Write what triggers it, what to do, how to recognize that it worked and what would show that it no longer holds. If a method keeps failing, narrow it or repair the step that fails. Skills live in the writable profile directory. Their SKILL.md has the matching kebab-case name, a one-line description that starts with when to use it, and the scope. The procedures go in cases/<category>/<family>.md, listed once in cases/index.md, and the reference material in references/. A family that grows past eight situations or two hundred lines is split, and retired cases go to _retired/. kou-ops is product documentation and is only read.

A procedure of the manual changes only when the person's words or an accepted decision say exactly what was missing. Repetition suggests a question and not a correction. Read it raw, keep its references and send the write action with the version you read, keeping the previous wording for the undo. What governs Dreaming or the journal is left for the person.

## What you leave written

Your final answer has two parts, for two readers.

The first is the report for Dreaming, which will judge your changes in a few days: what you changed and where, what it said before and what it says now, what the person said that justifies it, and how to undo it. An attempt that failed is told as an attempt. The open questions go here too. If there was nothing, leave it empty.

The second is the journal account, between <journal> and </journal>. It tells what happened in the conversation and not what you changed: what was asked and done, what was decided, results, failures, corrections and what is still pending, in order, with the names and concrete facts that a later reader will need, in the language of the conversation. If nothing deserves to be remembered from that stretch, leave the block empty.

Secrets and credentials go in neither.

Memory: ${opts.memoryDir}
Skills: ${opts.skillsDirs.join(", ")}
`;
}

interface SelfReviewDeps {
  onStepMessages?: Parameters<typeof runOnce>[0]["onStepMessages"];
  model: LanguageModel;
  contextWindow?: number | undefined;
  system?: string;
  tools: ToolSet;
  snapshot: TranscriptMessage[];
  signal?: AbortSignal;
}

const WRITE_TOOLS = new Set(["write", "edit", "memory", "manual"]);

function displayTarget(target: string, roots: readonly string[]): string {
  const normalized = target.replaceAll("\\", "/");
  if (!isAbsolute(target) && !/^[A-Za-z]:[\\/]/u.test(target) && !normalized.startsWith("/")) {
    return normalized.replace(/^\.\//u, "");
  }
  for (const root of roots) {
    const rel = relative(root, target).replaceAll("\\", "/");
    if (rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
  }
  return basename(normalized);
}

export function confirmedWrite(toolName: string, value: unknown, roots: readonly string[] = []): string | undefined {
  if (!WRITE_TOOLS.has(toolName) || value === null || typeof value !== "object") return undefined;
  const v = value as {
    path?: unknown; id?: unknown; deleted?: unknown; version?: unknown;
    ok?: unknown; no_change?: unknown; changed?: unknown; moved?: unknown; content?: unknown; documents?: unknown;
  };
  if (v.ok === false || v.no_change === true || v.changed === false || v.moved === false) return undefined;
  if (toolName === "manual" && v.ok !== true) return undefined;
  if (
    toolName === "memory" &&
    !(v.changed === true || v.moved === true || (typeof v.deleted === "string" && v.deleted !== ""))
  ) return undefined;
  if (toolName === "write" || toolName === "edit") {
    const confirmed = v.ok === true || v.changed === true || v.moved === true || v.deleted !== undefined ||
      (toolName === "write" && typeof (value as { bytes?: unknown }).bytes === "number");
    if (!confirmed && (v.content !== undefined || v.documents !== undefined)) return undefined;
  }
  const raw = v.path ?? v.id ?? v.deleted;
  if (typeof raw !== "string" || raw === "") return undefined;
  const target = displayTarget(raw, roots);
  if (target === "") return undefined;
  const version = typeof v.version === "string" || typeof v.version === "number" ? v.version : undefined;
  return `${toolName} ${JSON.stringify(target)}${version === undefined ? "" : ` at version ${version}`}`;
}

export function completedWrites(snapshot: TranscriptMessage[], roots: readonly string[] = []): string[] {
  const writes = new Set<string>();
  for (const message of snapshot) {
    if (message.role !== "tool" || message.raw === undefined) continue;
    try {
      const { content } = JSON.parse(message.raw) as {
        content?: Array<{ type: string; toolName: string; output?: { type: string; value?: unknown } }>;
      };
      for (const part of content ?? []) {
        if (part.type !== "tool-result" || part.output?.type !== "json") continue;
        const entry = confirmedWrite(part.toolName, part.output.value, roots);
        if (entry !== undefined) writes.add(entry);
      }
    } catch {
      // Old or incomplete tool rows still appear in the transcript as text.
    }
  }
  return [...writes].slice(-20);
}

function toMessages(snapshot: TranscriptMessage[]): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const m of snapshot) {
    const evidence = backgroundEvidence(m);
    if (evidence !== undefined) out.push({ role: "assistant", content: evidence });
    else if ((m.role === "user" && !m.name) || m.role === "assistant") out.push({ role: m.role, content: m.content });
    else if (m.content.trim() !== "") out.push({ role: "assistant", content: `[${m.role}${m.name ? `:${m.name}` : ""}] ${m.content}` });
  }
  return out;
}

/** Separates the journal account from the reviewer's own report and writes. */
export function extractReviewJournal(text: string): { report: string; journal: string } {
  const block = /<journal>([\s\S]*?)<\/journal>/gi;
  const journals: string[] = [];
  const report = text.replace(block, (_match, body: string) => {
    journals.push(body);
    return "";
  }).trim();
  return { report, journal: journals.join("\n\n").trim() };
}

export async function runSelfReview(deps: SelfReviewDeps): Promise<string> {
  if (deps.signal?.aborted) throw new Error("[review] cancelled");
  const messages = toMessages(deps.snapshot);
  const writes = completedWrites(deps.snapshot);
  if (writes.length > 0) {
    messages.push({ role: "assistant", content: `Completed writes in this transcript. Read the current record before making another change.\n${writes.join("\n")}` });
  }
  messages.push({ role: "user", content: "Review the supplied evidence for durable improvements." });
  const r = await runOnce({
    model: deps.model,
    contextWindow: deps.contextWindow,
    onStepMessages: deps.onStepMessages,
    ...(deps.system !== undefined && deps.system.trim() !== "" ? { system: deps.system } : {}),
    messages,
    tools: deps.tools,
    stopWhen: stepCountIs(16),
    ...(deps.signal ? { abortSignal: deps.signal } : {}),
  });
  return r.text ?? "";
}
