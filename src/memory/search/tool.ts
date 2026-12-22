// `memory_search`: the one memory tool. The agent reads and edits memory files with the
// normal read/write/edit tools; this one finds the right file and returns paths + highlights.
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { gated } from "../../tools/context/context.js";
import type { ToolContext } from "../../tools/context/context.js";
import { clip, oneLine } from "../../text.js";
import { searchPathsFor } from "./paths.js";
import { searchMemory } from "./retrieve.js";

const MAX_LANE = 5;
const HIGHLIGHT_CHARS = 500;

export const searchQuery = z.object({
  query: z.string().min(1).max(200).optional().describe("Search phrase or exact ID"),
  regex: z.string().min(1).max(300).optional().describe("Pattern without slashes over indexed text. Combine with semantic or keyword to rank matching evidence higher."),
  ignoreCase: z.boolean().optional().describe("Ignore case for regex, default true"),
  semantic: z.array(z.string().min(1).max(1000)).max(MAX_LANE).optional()
    .describe("Phrasings of what you are looking for (meaning-based)"),
  keyword: z.array(z.string().min(1).max(200)).max(MAX_LANE).optional()
    .describe("Exact terms: names, identifiers, dates, rare words"),
  topK: z.number().int().min(1).max(20).optional().describe("How many results to return"),
});

export type SearchQuery = z.input<typeof searchQuery>;

export function searchTerms(terms?: string[]): string[] {
  return (terms ?? []).map((s) => s.trim()).filter((s) => s !== "").slice(0, MAX_LANE);
}

export function searchInputs(input: SearchQuery) {
  const query = searchQuery.parse(input);
  const terms = searchTerms(query.query ? [query.query] : []);
  const semantic = searchTerms(query.semantic ?? terms);
  const keyword = searchTerms(query.keyword ?? (terms.length ? terms : semantic));
  if (!semantic.length && !keyword.length && !query.regex) throw new Error("Search needs query, keyword, semantic or regex.");
  return { semantic, keyword, regex: query.regex, ignoreCase: query.ignoreCase, topK: query.topK ?? 10 };
}

export function createMemorySearchTool(ctx: ToolContext): Tool {
  return tool({
    description:
      "Searches the memory files and returns the most relevant paths with a short highlight. Give several " +
      "semantic phrasings (what it means) and/or keyword terms (exact words, names, dates) — the more angles, " +
      "the better the result. Open the returned path with memory (action read) for the full note and its references.",
    inputSchema: zodSchema(searchQuery),
    execute: async (input: SearchQuery) =>
      gated("memory", ctx, { ...input, action: "search" }, async () => {
        const search = searchInputs(input);
        const paths = searchPathsFor(ctx.dataDir, ctx.memoryOpts);
        const hits = await searchMemory({
          memoryRoot: paths.memoryRoot,
          journalRoot: paths.journalRoot,
          profileRoot: paths.profileRoot,
          profileBase: paths.profileBase,
          dbPath: paths.dbPath,
          embedder: ctx.memoryEmbedder ?? null,
          reranker: ctx.memoryReranker ?? null,
          ...search,
        });
        return {
          total: hits.length,
          results: hits.map((h) => ({
            path: h.path,
            heading: h.heading,
            highlight: clip(oneLine(h.text), HIGHLIGHT_CHARS),
            score: Number(h.score.toFixed(4)),
            via: h.via,
          })),
        };
      }),
  });
}
