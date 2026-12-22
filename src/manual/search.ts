import { join } from "node:path";
import { tool, zodSchema, type Tool } from "ai";
import { searchMarkdown } from "../memory/search/retrieve.js";
import { searchInputs, searchQuery, type SearchQuery } from "../memory/search/tool.js";
import { clip, oneLine } from "../text.js";
import { gated, type ToolContext } from "../tools/context/context.js";
import { loadDocs, manualDir, parseDoc, type ManualDoc } from "./store.js";

function card(doc: ManualDoc, highlight?: string, via?: string[]) {
  return {
    id: doc.id,
    route: doc.route,
    kind: doc.kind,
    covers: doc.covers ?? "",
    doesNotCover: doc.doesNotCover ?? "",
    ...(via ? { via } : {}),
    ...(highlight === undefined ? {} : { highlight }),
  };
}

function normalizeRoute(value: string): string {
  return value.toLowerCase().replace(/\s*>\s*/g, " > ");
}

function searchText(stored: string, file: string): string {
  const doc = parseDoc(stored, file);
  return `# ${doc.route}\n\n${doc.id}\n\n${doc.covers ?? ""}\n\n${doc.body}`;
}

export function createManualSearchTool(ctx: ToolContext): Tool {
  return tool({
    description:
      "Finds current manual documents by exact ID or route, keywords, or meaning. Compare the returned coverage " +
      "cards, then open an applicable document with manual (action read) to load its full text and required references.",
    inputSchema: zodSchema(searchQuery),
    execute: (input: SearchQuery) => gated("manual", ctx, { ...input, action: "search" }, async () => {
      const search = searchInputs(input);
      const { semantic, keyword, topK } = search;
      const queries = [...new Set([...semantic, ...keyword])];
      const docs = [...(await loadDocs(ctx.dataDir)).values()].filter((doc) => doc.state === "current");
      const exact = queries.map(normalizeRoute).map((query) =>
        docs.filter((doc) => query === doc.id.toLowerCase() || query === normalizeRoute(doc.route)));
      const results = new Map(exact.flat().map((doc) => [doc.id, card(doc)]));
      if (docs.length === 0 || results.size >= topK || (!search.regex && exact.every((matches) => matches.length > 0))) {
        return { results: [...results.values()].slice(0, topK) };
      }
      const byFile = new Map(docs.map((doc) => [doc.file, doc]));
      const pool = Math.max(40, topK * 4);
      const hits = await searchMarkdown([{ dir: manualDir(ctx.dataDir), files: [...byFile.keys()], searchText }], {
        dbPath: join(ctx.dataDir, ".cache", "manual-search", "index.sqlite"),
        embedder: ctx.memoryEmbedder ?? null,
        reranker: ctx.memoryReranker ?? null,
        ...search,
        topK: pool,
        candidateK: pool,
      });
      for (const hit of hits) {
        const doc = byFile.get(hit.path);
        if (doc !== undefined && !results.has(doc.id)) {
          results.set(doc.id, card(doc, clip(oneLine(hit.body), 400), hit.via));
        }
        if (results.size === topK) break;
      }
      return { results: [...results.values()] };
    }),
  });
}
