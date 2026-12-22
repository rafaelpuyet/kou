import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../atomic.js";

/** A document in the manual: a route in the tree, a card saying what it covers, and text. */
export interface ManualDoc {
  id: string;
  kind: "info" | "situation";
  state: string;
  route: string;
  since: string;
  version: number;
  requires: string[];
  covers?: string;
  doesNotCover?: string;
  body: string;
  file: string;
}

export interface Omitted {
  id: string;
  reason: string;
}

export const DEPTH_LIMIT = 6;

export function manualDir(dataDir: string): string {
  return join(dataDir, "manual", "docs");
}

/** Fields a document may carry, in the order they are written back. */
const FIELDS = [
  "id",
  "kind",
  "state",
  "route",
  "since",
  "version",
  "covers",
  "does_not_cover",
  "requires",
] as const;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  return trimmed;
}

export function parseDoc(raw: string, file: string): ManualDoc {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n"));
  if (match === null) throw new Error(`manual document without front matter: ${file}`);
  const fields = new Map<string, string | string[]>();
  for (const line of match[1].split("\n")) {
    const at = line.indexOf(":");
    if (at < 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    fields.set(
      key,
      value.startsWith("[") && value.endsWith("]")
        ? value.slice(1, -1).split(",").map(unquote).filter((v) => v !== "")
        : unquote(value),
    );
  }
  const text = (key: string): string => {
    const value = fields.get(key);
    return typeof value === "string" ? value : "";
  };
  const list = (key: string): string[] => {
    const value = fields.get(key);
    return Array.isArray(value) ? value : [];
  };
  const id = text("id");
  if (id === "") throw new Error(`manual document without id: ${file}`);
  const kind = text("kind") === "situation" ? "situation" : "info";
  const version = Number.parseInt(text("version") === "" ? "1" : text("version"), 10);
  return {
    id,
    kind,
    state: text("state") === "" ? "current" : text("state"),
    route: text("route"),
    since: text("since"),
    version: Number.isFinite(version) ? version : 1,
    requires: list("requires"),
    ...(text("covers") === "" ? {} : { covers: text("covers") }),
    ...(text("does_not_cover") === "" ? {} : { doesNotCover: text("does_not_cover") }),
    body: match[2].trim(),
    file,
  };
}

function quote(value: string): string {
  return `"${value.replace(/"/g, "'").replace(/\n/g, " ")}"`;
}

export function serializeDoc(doc: ManualDoc): string {
  const lines = ["---"];
  for (const field of FIELDS) {
    const value = field === "does_not_cover" ? doc.doesNotCover : doc[field as keyof ManualDoc];
    if (value === undefined) continue;
    if (Array.isArray(value)) lines.push(`${field}: [${value.join(", ")}]`);
    else if (field === "covers" || field === "does_not_cover") lines.push(`${field}: ${quote(String(value))}`);
    else lines.push(`${field}: ${String(value)}`);
  }
  lines.push("---");
  return `${lines.join("\n")}\n${doc.body}\n`;
}

export async function loadDocs(dataDir: string): Promise<Map<string, ManualDoc>> {
  const dir = manualDir(dataDir);
  const files = await readdir(dir).catch(() => [] as string[]);
  const docs = new Map<string, ManualDoc>();
  for (const file of files.filter((f) => f.endsWith(".md")).sort()) {
    const doc = parseDoc(await readFile(join(dir, file), "utf-8"), file);
    docs.set(doc.id, doc);
  }
  return docs;
}

export async function saveDoc(dataDir: string, doc: ManualDoc): Promise<void> {
  const dir = manualDir(dataDir);
  const target = resolve(dir, doc.file);
  if (dirname(target) !== resolve(dir)) throw new Error("manual document path escapes the docs folder");
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(target, serializeDoc(doc));
}

export async function removeDoc(dataDir: string, doc: ManualDoc): Promise<void> {
  const dir = manualDir(dataDir);
  const target = resolve(dir, doc.file);
  if (dirname(target) !== resolve(dir)) throw new Error("manual document path escapes the docs folder");
  await rm(target);
}

export function render(doc: ManualDoc): string {
  const since = doc.since === "" ? "" : `@${doc.since}`;
  return `=== ${doc.id}${since} (${doc.route}) ===\n${doc.body}`;
}

/**
 * The document plus everything it requires, in order, each one once. A requirement that is
 * missing, out of date or deeper than the limit is reported instead of silently skipped.
 */
export function closure(
  docs: Map<string, ManualDoc>,
  id: string,
  limit = DEPTH_LIMIT,
): { documents: ManualDoc[]; omitted: Omitted[] } {
  const documents: ManualDoc[] = [];
  const seen = new Set<string>();
  const omitted: Omitted[] = [];
  const queue: Array<{ id: string; depth: number }> = [{ id, depth: 0 }];
  while (queue.length > 0) {
    const next = queue.shift()!;
    const doc = docs.get(next.id);
    if (doc === undefined) {
      omitted.push({ id: next.id, reason: "not found" });
      continue;
    }
    if (seen.has(doc.id)) continue;
    if (doc.state !== "current") {
      omitted.push({ id: doc.id, reason: `state ${doc.state}` });
      continue;
    }
    if (next.depth > limit) {
      omitted.push({ id: doc.id, reason: "depth" });
      continue;
    }
    seen.add(doc.id);
    documents.push(doc);
    for (const required of doc.requires) {
      if (!seen.has(required)) queue.push({ id: required, depth: next.depth + 1 });
    }
  }
  return { documents, omitted };
}

/** Ids that point at `id` right now. */
export function referrers(docs: Map<string, ManualDoc>, id: string): string[] {
  return [...docs.values()].filter((d) => d.id !== id && d.requires.includes(id)).map((d) => d.id);
}

/** A dependency cycle the document would close, or null. */
export function cycleThrough(docs: Map<string, ManualDoc>, doc: ManualDoc): string | null {
  const graph = new Map<string, string[]>();
  for (const entry of docs.values()) graph.set(entry.id, [...entry.requires]);
  graph.set(doc.id, [...doc.requires]);
  for (const start of graph.keys()) {
    const stack = [...(graph.get(start) ?? [])];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (next === start) return start;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(graph.get(next) ?? []));
    }
  }
  return null;
}

const EXPANDED = /===\s*[A-Za-z0-9_.-]+@|^--- coverage ---$/m;

export function conflictingManualId(docs: Map<string, ManualDoc>, id: string): string | undefined {
  const key = id.toLowerCase();
  for (const doc of docs.values()) {
    if (doc.id !== id && (doc.id.toLowerCase() === key || doc.file.toLowerCase() === `${key}.md`)) {
      return doc.id;
    }
  }
  return undefined;
}

/** Why the write would corrupt the manual, or an empty list. Empty means it may land. */
export function writeReasons(
  docs: Map<string, ManualDoc>,
  next: ManualDoc,
  version: number | undefined,
  allowDrop: readonly string[],
): string[] {
  const reasons: string[] = [];
  if (EXPANDED.test(next.body)) {
    reasons.push("the body carries expanded text (=== id@date or --- coverage ---): save the document, not what was read");
  }
  const unknown = next.requires.filter((id) => !docs.has(id) && id !== next.id);
  if (unknown.length > 0) reasons.push(`requires documents that do not exist: ${unknown.join(", ")}`);
  if (next.requires.includes(next.id)) reasons.push("a document cannot require itself");
  const current = docs.get(next.id);
  if (current !== undefined) {
    const dropped = current.requires.filter((id) => !next.requires.includes(id));
    const notAllowed = dropped.filter((id) => !allowDrop.includes(id));
    if (notAllowed.length > 0) {
      reasons.push(`drops requirements: ${notAllowed.join(", ")}; pass allowDrop to remove one on purpose`);
    }
    if (version === undefined) reasons.push(`the document is at version ${current.version}: pass version ${current.version} to overwrite it`);
    else if (current.version !== version) reasons.push(`stale version: the document is at ${current.version}, not ${version}`);
  } else {
    const conflicting = conflictingManualId(docs, next.id);
    if (conflicting !== undefined) reasons.push(`document ID conflicts with ${conflicting}`);
    if (version !== undefined) reasons.push("stale version: the document no longer exists");
  }
  const cycle = cycleThrough(docs, next);
  if (cycle !== null) reasons.push(`creates a cycle: ${cycle} would reach itself`);
  return reasons;
}
