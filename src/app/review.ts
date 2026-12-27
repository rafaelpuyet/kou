import { reviewTranscript } from "../review/transcript.js";
// Post-turn self-review wiring: three triggers (user messages, tool calls, output tokens)
// fire a background fork that stores memory/skills directly (no approval).
import { sha256Hex } from "../hash.js";
import { join } from "node:path";
import type { Tool, ToolSet } from "ai";
import type { KouConfig } from "../config/index.js";
import { createBaseTools, type ToolContext } from "../tools/registry.js";
import type { Policy } from "../tools/policy.js";
import { skillTool } from "../skills/index.js";
import { withFallback } from "../llm/fallback.js";
import { windowOf, type ResolvedModel } from "../llm/model-profiles.js";
import type { ModelCapabilities } from "../llm/provider.js";
import { withProviderSessionKey, withUsageOrigin } from "../tools/run-scope.js";
import { memoryDirFor, profileDir } from "../memory/loader.js";
import { appendActivityReport, localDate } from "../memory/journal.js";
import { withDb } from "../storage/database.js";
import { defaultSessionId, getSession, type loadTranscript } from "../session/index.js";
import type { TranscriptMessage } from "../session/index.js";
import {
  buildReviewerSystem,
  confirmedWrite,
  extractReviewJournal,
  ReviewCadence,
  REVIEW_THRESHOLD_USER_MESSAGES,
  runSelfReview,
  lastUserMessages,
} from "../review/self-review.js";
import { ReviewQueue } from "../review/queue.js";
import type { LoopContext } from "../gateway/index.js";
import { log, redact } from "../logger.js";
import type { ProviderFor } from "./turn/turn.js";

interface ReviewDeps extends Pick<ToolContext, "memoryEmbedder" | "memoryReranker"> {
  config: Pick<KouConfig, "memoryDir">;
  dataDir: string;
  policy: Policy;
  skillsDirs: string[];
  memoryLimits: { user: number; memory: number };
  systemChannel: string;
  rawConfig: unknown;
  resolveModel?: (ctx: { sessionId?: string }) => ResolvedModel & { capabilities?: ModelCapabilities };
  createProviderFor: ProviderFor;
  runCurator: () => void;
  /** Test seam. */
  runReview?: typeof runSelfReview;
  /** Test seam. */
  loadTranscript?: typeof loadTranscript;
}

/** Cap on the review summary kept in the system log. */
export const REVIEW_SUMMARY_LIMIT = 500;

/** Cap on the review report kept in the day's activity reports for Dreaming. */
export const REVIEW_REPORT_LIMIT = 4000;

/** Cap on the journal account a review leaves for the day's activity reports. */
export const REVIEW_JOURNAL_LIMIT = 4000;

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}\u2026`;
}

/** The reviewer has no model of its own: it inherits the profile model and the same chain. */
interface ReviewConfig {
  enabled: boolean;
}

export function readReviewConfig(rawConfig: unknown): ReviewConfig {
  const r = (rawConfig as Record<string, unknown> | null)?.["review"];
  if (typeof r !== "object" || r === null) return { enabled: true };
  return { enabled: (r as Record<string, unknown>)["enabled"] !== false };
}

export function createReview(deps: ReviewDeps): {
  resumePending: () => void;
  afterTurn: (turn: TranscriptMessage[], ctx: LoopContext) => Promise<void>;
  /** Feed output tokens from a completed turn so the token trigger accumulates. */
  addOutputTokens: (n: number, sessionId?: string) => void;
  /** Force a review now (called on compaction). */
  forceReview: (ctx: LoopContext) => Promise<void>;
  queue: ReviewQueue;
} {
  const { config, dataDir, policy, skillsDirs, memoryLimits, rawConfig, resolveModel, createProviderFor, runCurator } = deps;
  const runReview = deps.runReview ?? runSelfReview;
  const reviewCfg = readReviewConfig(rawConfig);
  const reviewMemoryOpts = {
    ...(config.memoryDir.trim() !== "" ? { memoryDir: config.memoryDir } : {}),
  };
  const reviewProfileDir = profileDir(dataDir);
  const targetRoots = [dataDir, ...skillsDirs];
  const queue = new ReviewQueue();
  const completed = new Map<string, string>();
  const enqueueReview = (sessionId: string, lastId: number, reason: string, signal: AbortSignal, fallback: TranscriptMessage[] = []): void => {
    queue.enqueue(async () => {
      try {
        const snapshot = deps.loadTranscript
          ? lastUserMessages(await deps.loadTranscript(dataDir, sessionId), REVIEW_THRESHOLD_USER_MESSAGES)
          : lastId === 0 ? fallback : reviewWindow(dataDir, sessionId, lastId);
        if (!snapshot.length) return;
        const chosen = resolveModel?.({ sessionId });
        const model = (chosen?.model ?? "").trim();
        if (chosen === undefined || model === "" || chosen.modelError !== undefined) return;
        // Compaction can queue the same transcript while the threshold review is running.
        const key = lastId ? "" : sha256Hex(JSON.stringify([sessionId, snapshot]));
        if (!lastId && completed.get(sessionId) === key) return;
        // Its own prompt, not the assistant's: a fork that inherits "talk to them, narrate the work"
        // behaves like the assistant and rewrites notes instead of adding to them.
        const systemReview = buildReviewerSystem({ memoryDir: memoryDirFor(dataDir, reviewMemoryOpts), skillsDirs });
        const writableRoots = skillsDirs.slice(0, 1);
        const reviewFile = createBaseTools({
          dataDir,
          policy,
          ungated: true,
          skillsDir: skillsDirs,
          memoryDir: reviewProfileDir,
          memoryOpts: reviewMemoryOpts,
          memoryLimits,
          memoryEmbedder: deps.memoryEmbedder ?? null,
          memoryReranker: deps.memoryReranker ?? null,
          readableRoots: skillsDirs,
          writableRoots,
          protectedWriteRoots: writableRoots.map((root) => join(root, "kou-ops")),
          requireFreshReadForEdit: true,
        });
        // Keep receipts only while a review can be replayed. Never store tool inputs here.
        const receipts: Record<string, string> = lastId ? withDb(dataDir, db => {
          const row = db.prepare("SELECT writes FROM review_pending WHERE session=? AND last_id=?").get(sessionId, lastId);
          return JSON.parse(String(row?.["writes"] ?? "{}"));
        }) : {};
        const reviewWrites = new Set(Object.values(receipts));
        const trackWrite = (name: string, tool: Tool): Tool => {
          const execute = tool.execute;
          if (typeof execute !== "function") return tool;
          return {
            ...tool,
            execute: async (input: unknown, options: unknown) => {
              const fingerprint = sha256Hex(JSON.stringify([name, input]));
              const previous = receipts[fingerprint];
              if (previous !== undefined) return { ok: true, alreadyApplied: previous };
              const result = await (execute as (i: unknown, o: unknown) => unknown)(input, options);
              const entry = confirmedWrite(name, result, targetRoots);
              if (entry !== undefined) {
                reviewWrites.add(entry);
                receipts[fingerprint] = redact(entry);
                if (lastId) withDb(dataDir, db => db.prepare(
                  "UPDATE review_pending SET writes=? WHERE session=? AND last_id=?"
                ).run(JSON.stringify(receipts), sessionId, lastId));
              }
              return result;
            },
          } as Tool;
        };
        const reviewTools: ToolSet = {
          skill: skillTool(skillsDirs, policy, false),
          read: reviewFile.read,
          write: trackWrite("write", reviewFile.write),
          edit: trackWrite("edit", reviewFile.edit),
        };
        for (const name of ["memory", "manual"]) {
          const tool = reviewFile[name];
          if (tool !== undefined) reviewTools[name] = trackWrite(name, tool);
        }
        const fb = (chosen.fallback ?? "").trim();
        let summary = "";
        let journalAccount = "";
        let failed = false;
        try {
          const ran = await withProviderSessionKey(`review:${sessionId}`, () =>
            withUsageOrigin("system", () =>
              withFallback({
                observe: chosen.observe,
                primary: model,
                ...(fb !== "" ? { fallback: fb } : {}),
                signal,
                run: (m) =>
                  runReview({
                    model: createProviderFor(m).model,
                    contextWindow: windowOf(chosen, m),
                    onStepMessages: reviewTranscript(dataDir, sessionId, m, reason),
                    ...(systemReview !== "" ? { system: systemReview } : {}),
                    tools: reviewTools,
                    snapshot,
                    signal,
                  }),
              }),
            ),
          );
          if (lastId) {
            withDb(dataDir, db => {
              db.exec("BEGIN IMMEDIATE");
              db.prepare("UPDATE review_progress SET completed=max(completed,?) WHERE session=?").run(lastId, sessionId);
              db.prepare("DELETE FROM review_pending WHERE session=? AND last_id=?").run(sessionId, lastId);
              db.exec("COMMIT");
            });
          } else completed.set(sessionId, key);
          if (ran.usedFallback) log.info(`[review] fallback model "${ran.model}"`);
          const parsed = extractReviewJournal(ran.result ?? "");
          summary = parsed.report;
          journalAccount = parsed.journal;
        } catch (err) {
          failed = true;
          const msg = err instanceof Error ? err.message : String(err);
          if (!/cancelado|abort|interrump/i.test(msg)) log.error(`[review] background error: ${msg}`);
        }
        const confirmed = [...reviewWrites];
        const writeLine = confirmed.length > 0 ? redact(`Confirmed writes: ${confirmed.join("; ")}`) : "";
        const rationale = redact(summary);
        const room = writeLine === "" ? REVIEW_REPORT_LIMIT : Math.max(0, REVIEW_REPORT_LIMIT - writeLine.length - 2);
        const body = [room > 0 ? clip(rationale, room) : "", writeLine].filter((part) => part !== "").join("\n\n");
        const display = clip(body, REVIEW_SUMMARY_LIMIT);
        if (!failed) {
          log.info(`[review] self-improvement ran (${reason}, ${snapshot.length} messages)${display === "" ? "" : `: ${display}`}`);
        }
        const live = getSession(dataDir, sessionId) !== undefined;
        if (live && journalAccount !== "") {
          try {
            const span = lastId > 0 ? String(lastId) : sha256Hex(JSON.stringify(snapshot)).slice(0, 16);
            await appendActivityReport(
              dataDir, localDate(), `[self-review] ${clip(journalAccount, REVIEW_JOURNAL_LIMIT)}`, reviewMemoryOpts,
              `review-journal:${sessionId}:${span}`, { sessionId, source: "self-review" },
            );
          } catch (err) {
            log.error(`[review] journal account failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (live && body !== "") {
          try {
            await appendActivityReport(dataDir, localDate(), `[review] ${clip(body, REVIEW_REPORT_LIMIT)}`, reviewMemoryOpts, undefined, { sessionId, source: "self-review" });
          } catch (err) {
            log.error(`[review] activity report failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (!failed) runCurator();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/cancelado|abort|interrump/i.test(msg)) log.error(`[review] background error: ${msg}`);
      }
    }, JSON.stringify([sessionId, lastId]));
  };

  function record(ctx: LoopContext, turn: TranscriptMessage[], force: boolean): void {
    if (!reviewCfg.enabled) return;
    const id = ctx.sessionId || defaultSessionId(dataDir);
    const pending = withDb(dataDir, db => {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT OR IGNORE INTO review_progress(session) VALUES(?)").run(id);
      const counts = db.prepare("SELECT users,tools,tokens,completed FROM review_progress WHERE session=?").get(id)!;
      const cadence = new ReviewCadence();
      cadence.userMessages = Number(counts["users"]);
      cadence.toolCalls = Number(counts["tools"]);
      cadence.outputTokens = Number(counts["tokens"]);
      if (!cadence.ingest(turn) && !force) {
        db.prepare("UPDATE review_progress SET users=?,tools=? WHERE session=?").run(cadence.userMessages,cadence.toolCalls,id);
        db.exec("COMMIT");
        return;
      }
      const reason = force ? "compaction" : cadence.firedBy();
      const lastId = deps.loadTranscript ? 0 : Number(db.prepare("SELECT max(id) AS id FROM messages WHERE agent=?").get(id)?.["id"] ?? 0);
      if (lastId > Number(counts["completed"])) {
        db.prepare("INSERT OR IGNORE INTO review_pending(session,last_id,reason) VALUES(?,?,?)").run(id,lastId,reason);
      }
      if (!force) db.prepare("UPDATE review_progress SET users=0,tools=0,tokens=0 WHERE session=?").run(id);
      db.exec("COMMIT");
      if (lastId && lastId <= Number(counts["completed"])) return;
      return {lastId, reason};
    });
    if (pending) enqueueReview(id,pending.lastId,pending.reason,ctx.signal,turn);
  }

  const afterTurn = async (turn: TranscriptMessage[], ctx: LoopContext) => record(ctx, turn, false);
  const forceReview = async (ctx: LoopContext) => record(ctx, [], true);
  const addOutputTokens = (n: number, sessionId?: string): void => {
    if (!reviewCfg.enabled || !Number.isFinite(n) || n <= 0) return;
    withDb(dataDir, db => db.prepare(`INSERT INTO review_progress(session,tokens) VALUES(?,?)
      ON CONFLICT(session) DO UPDATE SET tokens=tokens+excluded.tokens`).run(sessionId || defaultSessionId(dataDir),n));
  };
  const resumePending = () => {
    if (!reviewCfg.enabled) return;
    const pending = withDb(dataDir, db => db.prepare("SELECT session,last_id,reason FROM review_pending ORDER BY last_id").all());
    const signal = new AbortController().signal;
    for (const row of pending) enqueueReview(String(row["session"]),Number(row["last_id"]),String(row["reason"]),signal);
  };

  return { afterTurn, addOutputTokens, forceReview, queue, resumePending };
}

function reviewWindow(dataDir: string, sessionId: string, lastId: number): TranscriptMessage[] {
  return withDb(dataDir, db => {
    const rows = db.prepare(`SELECT role,content,name,at,raw FROM messages WHERE agent=? AND id<=?
      AND id>=coalesce((SELECT id FROM messages WHERE agent=? AND id<=? AND role='user' AND coalesce(name,'')=''
        ORDER BY id DESC LIMIT 1 OFFSET ?),0)
      AND EXISTS(SELECT 1 FROM review_pending WHERE session=? AND last_id=?)
      ORDER BY id`).all(sessionId,lastId,sessionId,lastId,REVIEW_THRESHOLD_USER_MESSAGES-1,sessionId,lastId);
    return rows.map(row => ({
      role: row["role"] as TranscriptMessage["role"], content: String(row["content"]),
      ...(row["name"] ? {name:String(row["name"])} : {}),
      ...(row["at"] ? {at:String(row["at"])} : {}),
      ...(row["raw"] ? {raw:String(row["raw"])} : {}),
    }));
  });
}
