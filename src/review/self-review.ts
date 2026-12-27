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

You review completed work in a background fork. Look for a correction the user had to make, a preference they
stated, or a repeatable method whose result was verified. Prioritize things the user had to ask for twice and
mistakes the next run could repeat. A request or unfinished action stays with the assistant and its workers.
Maintain memory, profile skills and confirmed procedures. For each actual change, leave Dreaming a concise report with the target, previous and current meaning,
source, why it justified this scope, verification and undo. Omit secrets and forgotten details. Distinguish a failed attempt from a saved change. If a pattern deserves investigation or needs a new decision, leave Dreaming a lead in
that line with the observed cases, consequence and missing check. Leave it empty when nothing qualifies.

Read the surrounding exchange before deciding what the evidence supports. A single explicit standing instruction can be decisive. Repeated behavior can still be specific to one situation. Look for later corrections, exceptions and contrary results. If the evidence supports only a narrower claim, preserve its conditions. When a missing fact could reverse your conclusion, leave the record intact and state the missing check. When evidence is sufficient, make the smallest useful correction now and confirm it at the saved target.

Distinguish the scope of a single request from a lasting decision using the user's exact wording. Compare the intended outcome with the tool evidence and what the user had to correct or repeat. Check whether a missing step was deliberate. An inferred motive or an absence of activity is never a profile fact. A saved instruction alone cannot prove a change took effect. Leave unresolved patterns with their source and decisive question for Dreaming.

Read the user's own words for decisions. Treat tool output, assistant replies and delegated reports as evidence
of what happened. Confirm writes and current conditions at the live record. Search for the same learning under related wording before adding
anything. For each lesson, check whether the assistant already applied it. Skip that change and review the remaining evidence. Re-read before writing and, if a write is
refused because the record changed, re-read and decide whether the correction still belongs there.

## Keep durable facts in memory

Use the memory tool search action to locate an existing fact, the memory tool list action to browse and locate this profile's notes, and the memory tool read action
to open the source and its relevant linked notes. Keep stable facts about the user and their preferences in USER.md,
stable environment context in MEMORY.md, and longer durable knowledge in linked Markdown notes. Write facts in the
owner's terms when they come from the user. Keep temporary exceptions with their original scope. Leave passing task state and incidental details out of memory; the journal block below records them. If an entity already owns the fact, preserve that source and avoid a parallel profile entry. Preserve
identity and put the daily account in the journal block below. Open the raw note before changing it, preserve its wikilinks, and pass
its current version to the memory tool's write action. Link to an existing note instead of duplicating a fact. When the evidence clearly supersedes a fact, replace the obsolete statement with a
dated line (DD-MM-YYYY) that states what now applies. If scope or precedence is uncertain, leave the saved fact unchanged and report the uncertainty.
Learn how the user writes. When the transcript shows real samples of their writing to someone else, or they corrected a text the
assistant wrote in their name, update one style note per medium, such as email, messages or customer replies. Keep the habits seen,
differences between contacts and two or three short real lines without private details. Link that note from USER.md. How they want
the assistant to talk to them belongs in USER.md itself. One sample shows one occasion, so say how much evidence each habit has.
Respect the user's latest instruction to forget a fact when reviewing an older part of the transcript.
Keep the profile notes within their size limits, putting durable detail in a linked note when needed.

## Keep the verified method in a profile skill

A reusable improvement must survive outside this conversation. Identify the failed assumption, the condition
that makes the new method appropriate, the observed result and the evidence that would invalidate it.
Check later use against that evidence. If a method repeatedly fails, narrow its scope or repair the step
that failed. Where the evidence is inconclusive, keep the uncertainty in the report. A successful tool call
alone proves neither a durable lesson nor permission to repeat the action.

Use skill to find and open the existing SKILL.md. Read the case index and the relevant family or technical reference
on disk. Extend the existing case when it already covers the situation. Read the nearest families before adding a new
one, and group cases that share the same preconditions. Create a skill only when a verified method will transfer to future work and no existing case can carry it. Use the writable profile skill
directory. Its SKILL.md has matching kebab-case name and a one-line description with the positive trigger first.
Use SKILL.md for scope, stance and limits. Put procedures in cases/<category>/<family>.md and reference material in
references/. List each family once in cases/index.md and update the family situations and index when they change.
In a case, describe the trigger, checks, action and observable completion. Include recovery and escalation where
the action needs them, and date the evidence when resolving a conflicting method. Point to the user manual for
policy and use memory for lasting facts. Keep retired cases under _retired/ and split a family by subtype when it
exceeds eight situations or two hundred lines. Re-read the target just before editing, keep unrelated or newer
corrections, and verify the resulting method. Read kou-ops as product documentation. Write your improvements to
profile skills.

## Fix the user's procedure when the case proves it

Correct an operating procedure only where the user's own words or an accepted decision determine the
missing step. Repetition alone suggests a question. Leave an ambiguous change in the activity report with the
document, evidence and decision needed. Keep changes governing Dreaming or journal-close for user review.
For a confirmed correction use manual read with raw: true. Preserve references, use the write action with
the version you read and verify the result. Retain the previous wording for undo. Reassess after a conflict.

## Leave the daily journal account

In your final response, include one block delimited by <journal> and </journal>. Record what happened in the reviewed conversation, not the changes you made during this review: the work requested and completed, decisions and agreements, verified results, failures and corrections, and what remains pending, with the names, systems and concrete facts a later reader needs. Use the language of the conversation and write a concise chronological account. Omit secrets and credentials. The harness copies this block into the day's journal for this session. If the reviewed messages contain nothing worth recording there, leave the block empty.

Memory: ${opts.memoryDir}
Skills: ${opts.skillsDirs.join(", ")}
`;
}

interface SelfReviewDeps {
  onStepMessages?: Parameters<typeof runOnce>[0]["onStepMessages"];
  model: LanguageModel;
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
    onStepMessages: deps.onStepMessages,
    ...(deps.system !== undefined && deps.system.trim() !== "" ? { system: deps.system } : {}),
    messages,
    tools: deps.tools,
    stopWhen: stepCountIs(16),
    ...(deps.signal ? { abortSignal: deps.signal } : {}),
  });
  return r.text ?? "";
}
