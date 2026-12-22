// Derived SQLite index for memory markdown: files (hash), chunks (vector + text) and an
// FTS5 table for the keyword lane, incremental by file hash. Disposable: it rebuilds.
import type { Dirent } from "node:fs";
import { mkdirSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Embedder } from "./embedder.js";
import { chunkId, chunkText, splitSections } from "./chunker.js";
import { isExcludedDir } from "./paths.js";
import { log } from "../../logger.js";
import { execFts5 } from "../../storage/fts5.js";
import { sha256Hex } from "../../hash.js";

interface MemoryFileEntry {
  key: string;
  hash: string;
  text: string;
}

interface IndexResult {
  indexed: number;
  skipped: number;
  deleted: number;
  chunks: number;
}

export interface ChunkHit {
  id: string;
  score: number;
}

export function embeddingToBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function blobToEmbedding(b: Uint8Array): Float32Array {
  // Copy into an aligned buffer: the SQLite blob offset may not be 4-byte aligned.
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Indexed before the embedder was configured, so an unchanged file still needs re-embedding. */
function hasMissingVectors(db: DatabaseSync, key: string): boolean {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM chunks WHERE relative_path = ? AND vector IS NULL")
    .get(key) as { n: number };
  return row.n > 0;
}

/** Complete past this many chunks but slow enough to log, so a sluggish search has a cause. */
const VECTOR_SCAN_WARN_THRESHOLD = 20_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  relative_path TEXT NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  body TEXT NOT NULL,
  vector BLOB,
  file_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(relative_path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED,
  text,
  tokenize='unicode61 remove_diacritics 1'
);
`;

export function openIndex(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  // The watcher and a search both write this file: without a busy timeout the second fails.
  db.exec("PRAGMA busy_timeout = 5000;");
  execFts5(db, SCHEMA);
  return db;
}

function readIndexMeta(db: DatabaseSync, key: string): string {
  const row = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? "";
}

function writeIndexMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

/** One directory contributing `.md` files. `base` is what the stored relative path is computed
 * from (defaults to `dir`). */
export interface MemoryRoot {
  dir: string;
  base?: string;
  skipDirs?: readonly string[];
  /** Index these under `dir` instead of scanning it: the base notes share a folder with SOUL.md. */
  files?: readonly string[];
  searchText?: (text: string, file: string) => string;
}

type MemoryRootInput = string | MemoryRoot;

interface NormalizedRoot {
  dir: string;
  base: string;
  skipDirs: ReadonlySet<string>;
  files: readonly string[];
  searchText?: MemoryRoot["searchText"];
}

function normalizeRoots(roots: MemoryRootInput | readonly MemoryRootInput[]): NormalizedRoot[] {
  const list: readonly MemoryRootInput[] = Array.isArray(roots) ? roots : [roots as MemoryRootInput];
  return list.map((r) =>
    typeof r === "string"
      ? { dir: r, base: r, skipDirs: new Set<string>(), files: [] }
      : { dir: r.dir, base: r.base ?? r.dir, skipDirs: new Set(r.skipDirs ?? []), files: r.files ?? [], searchText: r.searchText },
  );
}

function listMemoryFiles(root: string, skipDirs?: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const visit = (current: string): void => {
    let dirents: Dirent[];
    try {
      dirents = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      if (isExcludedDir(entry.name)) continue;
      if (entry.isDirectory() && skipDirs?.has(entry.name) === true) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) found.push(full);
    }
  };
  visit(root);
  return found;
}

async function readEntries(roots: readonly NormalizedRoot[]): Promise<MemoryFileEntry[]> {
  const out: MemoryFileEntry[] = [];
  for (const root of roots) {
    const paths =
      root.files.length > 0 ? root.files.map((name) => join(root.dir, name)) : listMemoryFiles(root.dir, root.skipDirs);
    for (const absPath of paths) {
      let text: string;
      try {
        const stored = await readFile(absPath, "utf-8");
        text = root.searchText?.(stored, absPath) ?? stored;
      } catch {
        continue;
      }
      out.push({
        key: relative(root.base, absPath).replace(/\\/g, "/"),
        hash: sha256Hex(text),
        text,
      });
    }
  }
  return out;
}

interface NewChunk {
  heading: string;
  text: string;
  body: string;
  vector: Float32Array | null;
}

function removeFile(db: DatabaseSync, key: string): void {
  const ids = db.prepare("SELECT id FROM chunks WHERE relative_path = ?").all(key) as Array<{ id: string }>;
  db.exec("BEGIN");
  try {
    const delFts = db.prepare("DELETE FROM chunks_fts WHERE chunk_id = ?");
    for (const { id } of ids) delFts.run(id);
    db.prepare("DELETE FROM chunks WHERE relative_path = ?").run(key);
    db.prepare("DELETE FROM files WHERE path = ?").run(key);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function replaceFile(db: DatabaseSync, key: string, hash: string, chunks: NewChunk[]): void {
  const ids = db.prepare("SELECT id FROM chunks WHERE relative_path = ?").all(key) as Array<{ id: string }>;
  db.exec("BEGIN");
  try {
    const delFts = db.prepare("DELETE FROM chunks_fts WHERE chunk_id = ?");
    for (const { id } of ids) delFts.run(id);
    db.prepare("DELETE FROM chunks WHERE relative_path = ?").run(key);
    db.prepare("INSERT OR REPLACE INTO files (path, hash) VALUES (?, ?)").run(key, hash);
    const insChunk = db.prepare(
      "INSERT INTO chunks (id, relative_path, heading, text, body, vector, file_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const insFts = db.prepare("INSERT INTO chunks_fts (chunk_id, text) VALUES (?, ?)");
    chunks.forEach((c, i) => {
      const id = chunkId(key, c.heading, i);
      insChunk.run(id, key, c.heading, c.text, c.body, c.vector ? embeddingToBlob(c.vector) : null, hash);
      insFts.run(id, c.text);
    });
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** A single string is a root whose stored paths are relative to itself. */
export async function indexMemory(
  roots: MemoryRootInput | readonly MemoryRootInput[],
  dbPath: string,
  embedder: Embedder | null,
): Promise<IndexResult> {
  const db = openIndex(dbPath);
  try {
    // Vectors are only comparable within the same embedder (model AND endpoint) and the same
    // length, else cosine returns nonsense silently: drop and re-embed them in this pass.
    const identity = embedder?.identity ?? "";
    const previous = readIndexMeta(db, "embedder");
    const previousDim = Number(readIndexMeta(db, "embedder_dim")) || 0;
    const dim = embedder?.dim() ?? 0;
    const dimensionChanged = previousDim > 0 && dim > 0 && previousDim !== dim;
    if (identity !== "" && (previous !== identity || dimensionChanged)) {
      const before = (db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE vector IS NOT NULL").get() as { n: number }).n;
      if (before > 0) {
        db.exec("UPDATE chunks SET vector = NULL");
        log.warn(
          dimensionChanged && previous === identity
            ? `[memory] embedder ${identity} now returns ${dim}-dim vectors (was ${previousDim}): re-embedding ${before} chunk(s)`
            : `[memory] embedder changed (${previous || "none"} -> ${identity}): re-embedding ${before} chunk(s)`,
        );
      }
      writeIndexMeta(db, "embedder", identity);
    }
    const files = await readEntries(normalizeRoots(roots));
    const known = new Map(
      (db.prepare("SELECT path, hash FROM files").all() as Array<{ path: string; hash: string }>).map(
        (r) => [r.path, r.hash] as const,
      ),
    );
    const current = new Set(files.map((f) => f.key));

    let deleted = 0;
    for (const key of known.keys()) {
      if (!current.has(key)) {
        removeFile(db, key);
        deleted++;
      }
    }

    let indexed = 0;
    let skipped = 0;
    for (const file of files) {
      // Skip only when the file is unchanged AND every chunk already carries a vector.
      const unchanged = known.get(file.key) === file.hash;
      if (unchanged && !(embedder && !embedder.coolingDown && hasMissingVectors(db, file.key))) {
        skipped++;
        continue;
      }
      const sections = splitSections(file.text);
      const texts = sections.map((s) => chunkText(file.key, s));
      const vectors = embedder && texts.length > 0 ? await embedder.embed(texts) : [];
      replaceFile(
        db,
        file.key,
        file.hash,
        sections.map((s, i) => ({ heading: s.heading, text: texts[i]!, body: s.body, vector: vectors[i] ?? null })),
      );
      indexed++;
    }

    // Record the length this pass produced, so the next open catches a change from index_meta.
    const finalDim = embedder?.dim() ?? 0;
    if (identity !== "" && finalDim > 0) writeIndexMeta(db, "embedder_dim", String(finalDim));

    const chunks = (db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }).n;
    return { indexed, skipped, deleted, chunks };
  } finally {
    db.close();
  }
}

/** Cosine over every embedding, best-first: the scan is not capped, so an old chunk is never left
 * out; vectors from another model are skipped AND marked stale, so the next pass re-embeds them. */
export function searchVector(db: DatabaseSync, query: Float32Array, limit = 20): ChunkHit[] {
  const rows = db
    .prepare("SELECT id, vector FROM chunks WHERE vector IS NOT NULL ORDER BY rowid DESC")
    .all() as Array<{ id: string; vector: Uint8Array }>;
  if (rows.length > VECTOR_SCAN_WARN_THRESHOLD) {
    log.warn(
      `[memory] semantic search scanned ${rows.length} vectors (over ${VECTOR_SCAN_WARN_THRESHOLD}); the index is large and searches may be slow`,
    );
  }
  const scored: ChunkHit[] = [];
  const mismatched: string[] = [];
  for (const r of rows) {
    const v = blobToEmbedding(r.vector);
    if (v.length !== query.length) {
      mismatched.push(r.id);
      continue;
    }
    scored.push({ id: r.id, score: cosine(query, v) });
  }
  if (mismatched.length > 0) {
    const clear = db.prepare("UPDATE chunks SET vector = NULL WHERE id = ?");
    for (const id of mismatched) clear.run(id);
    log.warn(`[memory] dropped ${mismatched.length} vector(s) with a mismatched dimension; they will be re-embedded`);
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/** Insert thousands separators: "4000" -> "4.000". */
function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/** Grouped variants too, so a query "4000" also matches a document written "4.000". */
function expandTerm(t: string): string[] {
  if (!/^\$?\d[\d.,]*$/.test(t)) return [t];
  const digits = t.replace(/\D/g, "");
  if (digits.length < 4) return [t];
  return [t, digits, groupThousands(digits)];
}

export function ftsSearch(db: DatabaseSync, query: string, limit = 20): ChunkHit[] {
  const terms = query
    .split(/\s+/)
    .map((t) => t.replace(/["]/g, "").trim())
    .filter((t) => t !== "");
  if (terms.length === 0) return [];
  const expanded = [...new Set(terms.flatMap(expandTerm))];
  const match = expanded.map((t) => `"${t}"`).join(" OR ");
  try {
    const rows = db
      .prepare("SELECT chunk_id AS id, bm25(chunks_fts) AS score FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY score LIMIT ?")
      .all(match, limit) as Array<{ id: string; score: number }>;
    return rows.map((r) => ({ id: r.id, score: r.score }));
  } catch {
    return [];
  }
}
