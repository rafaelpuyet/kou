// Hybrid memory retrieval: keyword (FTS5) + semantic (vector) lanes fused with Reciprocal
// Rank Fusion, a double-hit bonus when both agree, and an optional reranker. Returns paths
// + highlights, never full documents.
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { ftsSearch, indexMemory, openIndex, searchVector, type ChunkHit, type MemoryRoot } from "./index-store.js";
import type { Embedder } from "./embedder.js";
import type { Reranker } from "./reranker.js";
import { tsWorkerExecArgv } from "../../worker-exec.js";

type PatternHit = ChunkHit & { excerpt: string };

/** Dev runs the .ts source; a tsc build leaves .js next to the compiled entry. */
const REGEX_WORKER = import.meta.url.endsWith(".ts") ? "./regex-worker.ts" : "./regex-worker.js";

async function matchChunks(path: string, pattern: string, ignoreCase: boolean, limit: number): Promise<PatternHit[]> {
  const workerPath = new URL(REGEX_WORKER, import.meta.url);
  const worker = new Worker(workerPath, {
    workerData: { path, pattern, ignoreCase, limit },
    execArgv: tsWorkerExecArgv(workerPath) ?? [],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error("Pattern search timed out. Narrow the expression."));
    }, 3000);
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => clearTimeout(timer));
  });
}

interface MemorySearchQuery {
  patterns?: PatternHit[];
  semantic?: string[];
  keyword?: string[];
}

interface MemorySearchHit {
  path: string;
  heading: string;
  text: string;
  body: string;
  score: number;
  via: string[];
}

const RRF_K = 60;
const DOUBLE_HIT_BONUS = 0.02;

interface Lane {
  kind: "keyword" | "semantic" | "regex";
  hits: ChunkHit[];
}

interface Fused {
  hit: ChunkHit;
  via: string[];
}

/** Each query string is its own lane, so a chunk surfaced by several phrasings ranks higher. */
async function hybridSearch(
  db: DatabaseSync,
  query: MemorySearchQuery,
  opts: { embedder: Embedder | null; candidateK?: number },
): Promise<Fused[]> {
  const candidateK = opts.candidateK ?? 20;
  const lanes: Lane[] = [];
  if (query.patterns?.length) lanes.push({ kind: "regex", hits: query.patterns });

  for (const kw of query.keyword ?? []) {
    const t = kw.trim();
    if (t !== "") lanes.push({ kind: "keyword", hits: ftsSearch(db, t, candidateK) });
  }
  if (opts.embedder) {
    const semantic = (query.semantic ?? []).map((sem) => sem.trim()).filter((sem) => sem !== "");
    if (semantic.length > 0) {
      const vectors = await opts.embedder.embed(semantic);
      for (const v of vectors) {
        if (v !== undefined) lanes.push({ kind: "semantic", hits: searchVector(db, v, candidateK) });
      }
    }
  }

  const scores = new Map<string, number>();
  const kinds = new Map<string, Set<string>>();
  for (const lane of lanes) {
    lane.hits.forEach((h, i) => {
      scores.set(h.id, (scores.get(h.id) ?? 0) + 1 / (RRF_K + i + 1));
      const set = kinds.get(h.id) ?? new Set<string>();
      set.add(lane.kind);
      kinds.set(h.id, set);
    });
  }

  const fused: Fused[] = [...scores.entries()].map(([id, base]) => {
    const set = kinds.get(id)!;
    const bonus = set.has("keyword") && set.has("semantic") ? DOUBLE_HIT_BONUS : 0;
    return { hit: { id, score: base + bonus }, via: [...set] };
  });
  fused.sort((a, b) => b.hit.score - a.hit.score);
  return fused;
}

interface ChunkRow {
  path: string;
  heading: string;
  text: string;
  body: string;
}

function chunkRows(db: DatabaseSync, ids: string[]): Map<string, ChunkRow> {
  const stmt = db.prepare("SELECT relative_path, heading, text, body FROM chunks WHERE id = ?");
  const out = new Map<string, ChunkRow>();
  for (const id of ids) {
    const row = stmt.get(id) as
      | { relative_path: string; heading: string; text: string; body: string }
      | undefined;
    if (row !== undefined) {
      out.set(id, { path: row.relative_path, heading: row.heading, text: row.text, body: row.body });
    }
  }
  return out;
}

interface SearchOptions {
  dbPath: string;
  regex?: string;
  ignoreCase?: boolean;
  embedder: Embedder | null;
  reranker: Reranker | null;
  semantic: string[];
  keyword: string[];
  topK: number;
  candidateK?: number;
}

interface SearchMemoryOptions extends SearchOptions {
  memoryRoot: string;
  journalRoot?: string;
  /** When set, MEMORY.md and USER.md are indexed. */
  profileRoot?: string;
  /** The state root, so a hit can be opened directly. */
  profileBase?: string;
}

/** `SOUL.md` is absent on purpose: identity is fixed in the system prompt, and indexing it would
 * resurface old identity text as if it were retrievable knowledge. */
const PROFILE_BASE_FILES = ["MEMORY.md", "USER.md"] as const;

function searchRoots(opts: SearchMemoryOptions): MemoryRoot[] {
  return [
    { dir: opts.memoryRoot, base: opts.memoryRoot, skipDirs: ["journal"] },
    ...(opts.journalRoot !== undefined && opts.journalRoot !== ""
      ? [{ dir: opts.journalRoot, base: opts.memoryRoot }]
      : []),
    ...(opts.profileRoot !== undefined && opts.profileRoot !== ""
      ? [{ dir: opts.profileRoot, base: opts.profileBase ?? opts.profileRoot, files: PROFILE_BASE_FILES }]
      : []),
  ];
}

export async function searchMemory(opts: SearchMemoryOptions): Promise<MemorySearchHit[]> {
  return searchMarkdown(searchRoots(opts), opts);
}

export async function searchMarkdown(roots: readonly MemoryRoot[], opts: SearchOptions): Promise<MemorySearchHit[]> {
  const patternOnly = !!opts.regex && !opts.keyword.length && !opts.semantic.length;
  await indexMemory(roots, opts.dbPath, patternOnly ? null : opts.embedder);
  const patterns = opts.regex
    ? await matchChunks(opts.dbPath, opts.regex, opts.ignoreCase ?? true, opts.candidateK ?? opts.topK)
    : [];
  const excerpts = new Map(patterns.map((hit) => [hit.id, hit.excerpt]));
  const db = openIndex(opts.dbPath);
  try {
    const fused = await hybridSearch(
      db,
      { semantic: opts.semantic, keyword: opts.keyword, patterns },
      { embedder: opts.embedder, candidateK: opts.candidateK },
    );
    if (fused.length === 0) return [];
    const rows = chunkRows(db, fused.map((f) => f.hit.id));

    let ordered = fused;
    if (opts.reranker && !patternOnly) {
      const pool = fused.slice(0, opts.candidateK ?? 20);
      const docs = pool.map((f) => rows.get(f.hit.id)?.text ?? "");
      const queryStr = (opts.semantic.join(" ") || opts.keyword.join(" ")).trim();
      try {
        const ranked = await opts.reranker.rerank(queryStr, docs, opts.topK);
        if (ranked.length > 0) {
          const seen = new Set<number>();
          const head: Fused[] = [];
          for (const r of ranked) {
            const item = pool[r.index];
            if (item === undefined || seen.has(r.index)) continue;
            seen.add(r.index);
            head.push({ hit: { id: item.hit.id, score: r.score }, via: item.via });
          }
          const rest = pool.filter((_, i) => !seen.has(i));
          ordered = [...head, ...rest, ...fused.slice(pool.length)];
        }
      } catch {
        // Reranker unavailable: keep the fused order.
      }
    }

    return ordered.slice(0, opts.topK).map((f) => {
      const r = rows.get(f.hit.id);
      return {
        path: r?.path ?? "",
        heading: r?.heading ?? "",
        text: excerpts.get(f.hit.id) ?? r?.text ?? "",
        body: excerpts.get(f.hit.id) ?? r?.body ?? "",
        score: f.hit.score,
        via: f.via,
      };
    });
  } finally {
    db.close();
  }
}
