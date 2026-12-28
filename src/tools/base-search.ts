import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { listSessions } from "../subagents/sessions.js";
import { searchTranscript } from "../session/search.js";
import { searchChat } from "../session/chat-search.js";
import { defaultSessionId, listSessions as listChatSessions, resolveSessionId } from "../session/sessions.js";
import { runSearch } from "./search/search-engine.js";
import { currentRunScope } from "./run-scope.js";
import { gated } from "./context/context-approval.js";
import type { BoundPath } from "./base-helpers.js";
import type { ToolContext } from "./context/context-types.js";

export function createSearchTools(
  ctx: ToolContext,
  filePath: (input: string, writing?: boolean) => BoundPath,
): { searchFiles: Tool; searchHistory: Tool } {
  const searchFiles = tool({
    description: "Finds files by name or content.",
    inputSchema: zodSchema(
      z.object({
        query: z.string().min(1).max(500).describe("Search string or regex"),
        path: z.string().default(".").describe("Directory relative to DATA_DIR or absolute"),
        glob: z.string().max(200).optional().describe("Glob filter. A slash makes it root-relative ('src/**/*.js'); without one it matches the file name at any depth ('*.ts')"),
        regex: z.boolean().default(false),
        ignoreCase: z.boolean().default(false).describe("Case-insensitive matching (default: case-sensitive)"),
        mode: z.enum(["content", "files"]).default("content"),
        limit: z.number().int().min(1).max(1000).default(50),
        timeoutMs: z.number().int().positive().max(300_000).optional().describe("Cut the search after this many milliseconds (default 60000)"),
      }),
    ),
    execute: async (input: { query: string; path?: string; glob?: string; regex?: boolean; ignoreCase?: boolean; mode?: "content" | "files"; limit?: number; timeoutMs?: number }) => {
      const path = filePath(input.path ?? ".");
      return gated("search_files", ctx, { path: input.path, query: input.query }, async () => {
        const q = (input.query ?? "").trim();
        if (q === "") throw new Error("search_files requires non-empty query");
        if (input.regex === true) {
          try {
            new RegExp(q, input.ignoreCase === true ? "i" : "");
          } catch (err) {
            throw new Error(`invalid regex: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const root = path.real();
        const { timedOut, ...r } = await runSearch(
          {
            root,
            dataDir: ctx.dataDir,
            query: q,
            regex: input.regex ?? false,
            ignoreCase: input.ignoreCase ?? false,
            ...(input.glob !== undefined && input.glob !== "" ? { glob: input.glob } : {}),
            limit: input.limit ?? 50,
            onlyNames: (input.mode ?? "content") === "files",
          },
          input.timeoutMs,
        );
        return {
          query: q,
          path: input.path ?? ".",
          mode: input.mode ?? "content",
          ...r,
          ...(timedOut ? { timed_out: true, note: "the search hit its time limit: the matches are what it reached" } : {}),
        };
      }, { path: path.validate });
    },
  });

  const searchHistory = tool({
    description: "Searches the visible chat or the raw transcript of this session, or of the person's other chat sessions with `session`. Chat results include messages, attachments, calls, reactions, questions, views and errors, and accept `id` to read one event exactly; transcript search requires a keyword.",
    inputSchema: zodSchema(z.object({
      view: z.enum(["chat", "transcript"]).default("chat"),
      session: z.string().optional().describe("Session id from the `sessions` list, or `all` to search every chat session; omit it for the current one. With `all`, each result names its session"),
      id: z.number().int().positive().optional().describe("Chat view only: return the chat event with this id"),
      keyword: z.string().min(1).max(200).optional(),
      from: z.string().optional().describe("Inclusive ISO 8601 start timestamp, chat view only"),
      to: z.string().optional().describe("Inclusive ISO 8601 end timestamp, chat view only"),
      limit: z.number().int().min(1).max(100).default(20),
    })),
    execute: async (input: { view?: "chat" | "transcript"; session?: string; id?: number; keyword?: string; from?: string; to?: string; limit?: number }) =>
      gated("search_history", ctx, input, async () => {
        const scope = currentRunScope();
        const wanted = input.session?.trim() || undefined;
        const every = wanted === "all" ? listChatSessions(ctx.dataDir) : undefined;
        const nameOf = new Map(every?.map(({ id, name }) => [id, name]));
        const sessionId = every !== undefined || wanted === undefined
          ? scope?.chatSessionId ?? defaultSessionId(ctx.dataDir)
          : resolveSessionId(ctx.dataDir, wanted);
        if (input.view === "transcript") {
          if (input.id !== undefined) throw new Error("id lookup is only available in chat view");
          if (!input.keyword?.trim()) throw new Error("transcript search requires a keyword");
          if (input.from !== undefined || input.to !== undefined) throw new Error("date filters are only available in chat view");
          const child = scope?.sessionId?.startsWith("session-") || scope?.sessionId?.startsWith("subagent-");
          const children = child || wanted !== undefined ? [] : listSessions(ctx.dataDir, scope?.routineName).map(({ id }) => `session-${id}`);
          const agents = every?.map(({ id }) => id) ?? [sessionId, ...children];
          const matches = await searchTranscript(ctx.dataDir, input.keyword.trim(), input.limit ?? 20, agents);
          return { view: "transcript", matches: every === undefined ? matches : matches.map((match) => ({ ...match, sessionName: nameOf.get(match.session) })) };
        }
        if (every === undefined) return { view: "chat", messages: await searchChat(ctx.dataDir, { ...input, sessionId }) };
        const found = await Promise.all(every.map(async ({ id, name }) =>
          (await searchChat(ctx.dataDir, { ...input, sessionId: id })).map((message) => Object.assign(message, { session: id, sessionName: name }))));
        return { view: "chat", messages: found.flat().sort((a, b) => a.at.localeCompare(b.at) || Number(a.id) - Number(b.id)).slice(-(input.limit ?? 20)) };
      }),
  });

  return { searchFiles, searchHistory };
}
