// Records live in sets with their own tag vocabulary; one unique identifier per record,
// Markdown content/context, typed links across sets. SQLite in <dataDir>/kou.db is the
// truth; the agent reads and writes through the record tool.
import type { DatabaseSync } from "node:sqlite";
export { openDb, withDb } from "../storage/database.js";

export interface RecordSet {
  name: string;
  description: string;
  tags: string[];
  records: number;
  createdAt: string;
  updatedAt: string;
}

export interface RecordItem {
  ref: string;
  set: string;
  identifier: string;
  platform: string;
  title: string;
  content: string;
  context: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RecordLink {
  type: string;
  /** `to` when this record points at the neighbor, `from` when the neighbor points here. */
  direction: "from" | "to";
  /** The neighbor, complete: content, context, tags and identifier. */
  record: RecordItem;
}

export interface RecordTodo {
  id: string;
  title: string;
  content?: string;
  context?: string;
  due?: string;
  updatedAt: string;
}

export interface RecordDetail extends RecordItem {
  links: RecordLink[];
  todos: RecordTodo[];
}

export interface RecordSummary {
  ref: string;
  set: string;
  title: string;
  tags: string[];
  updatedAt: string;
}

export interface SaveSetInput {
  name: string;
  description?: string;
  tags?: string[];
}

export interface SaveRecordInput {
  ref?: string;
  set?: string;
  identifier?: string;
  platform?: string;
  title?: string;
  content?: string;
  context?: string;
  tags?: string[];
  expectedUpdatedAt?: string;
}

export interface SearchRecordsInput {
  q?: string;
  set?: string;
  tag?: string;
  limit?: number;
  offset?: number;
}

const MAX_TAGS = 40;
const MAX_TAG_CHARS = 40;
const MAX_IDENTIFIER = 200;
export const MAX_TITLE = 200;
export const MAX_TEXT = 40_000;

export function nowISO(): string {
  return new Date().toISOString();
}

export function cleanName(value: string, label: string): string {
  const name = value.trim();
  if (name === "") throw new Error(`${label} cannot be empty`);
  if (name.includes("/")) throw new Error(`${label} cannot contain "/"`);
  if (name.length > 120) throw new Error(`${label} is too long`);
  return name;
}

export function cleanIdentifier(value: string): string {
  const id = value.trim();
  if (id === "") throw new Error("identifier cannot be empty");
  if (id.includes("/")) throw new Error('identifier cannot contain "/"');
  if (id.length > MAX_IDENTIFIER) throw new Error("identifier is too long");
  return id;
}

export function cleanTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const tag = raw.trim();
    if (tag === "") continue;
    if (tag.includes("/")) throw new Error('a tag cannot contain "/"');
    if (tag.length > MAX_TAG_CHARS) throw new Error(`tag "${tag}" is too long`);
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (out.length > MAX_TAGS) throw new Error(`a set holds at most ${MAX_TAGS} tags`);
  return out;
}

export function recordRef(set: string, identifier: string): string {
  return `${set}/${identifier}`;
}

/** The public pointer is `set/identifier`; both parts are required. */
export function parseRecordRef(ref: string): { set: string; identifier: string } {
  const value = ref.trim();
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    throw new Error('a record reference is "set/identifier"');
  }
  const set = value.slice(0, slash);
  const identifier = value.slice(slash + 1);
  if (set.includes("/") || identifier.includes("/")) {
    throw new Error('a record reference is "set/identifier"');
  }
  return { set, identifier };
}

export interface SetRow {
  id: number;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
}

export interface RecordRow {
  id: number;
  set_id: number;
  set: string;
  identifier: string;
  platform: string;
  title: string;
  content: string;
  context: string;
  created_at: string;
  updated_at: string;
}

export function tagsOf(db: DatabaseSync, setId: number): string[] {
  return (db.prepare("SELECT tag FROM set_tags WHERE set_id = ? ORDER BY tag").all(setId) as Array<{ tag: string }>)
    .map((row) => row.tag);
}

export function recordTags(db: DatabaseSync, recordId: number): string[] {
  return (db.prepare("SELECT tag FROM record_tags WHERE record_id = ? ORDER BY tag").all(recordId) as Array<{ tag: string }>)
    .map((row) => row.tag);
}

export function setFromRow(db: DatabaseSync, row: SetRow): RecordSet {
  const count = db.prepare("SELECT COUNT(*) AS n FROM records WHERE set_id = ?").get(row.id) as { n: number };
  return {
    name: row.name,
    description: row.description,
    tags: tagsOf(db, row.id),
    records: count.n,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function recordFromRow(db: DatabaseSync, row: RecordRow): RecordItem {
  return {
    ref: recordRef(row.set, row.identifier),
    set: row.set,
    identifier: row.identifier,
    platform: row.platform,
    title: row.title,
    content: row.content,
    context: row.context,
    tags: recordTags(db, row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const SELECT_RECORD = `
  SELECT r.id, r.set_id, s.name AS "set", r.identifier, r.platform,
         r.title, r.content, r.context, r.created_at, r.updated_at
  FROM records r JOIN sets s ON s.id = r.set_id
`;

export function findRecordRow(db: DatabaseSync, ref: string): RecordRow | undefined {
  const { set, identifier } = parseRecordRef(ref);
  return db.prepare(`${SELECT_RECORD} WHERE s.name = ? COLLATE NOCASE AND r.identifier = ? COLLATE NOCASE`)
    .get(set, identifier) as RecordRow | undefined;
}

export function resolveSet(db: DatabaseSync, name: string): SetRow {
  const row = db.prepare("SELECT * FROM sets WHERE name = ? COLLATE NOCASE").get(name.trim()) as unknown as SetRow | undefined;
  if (row === undefined) throw new Error(`set not found: ${name}`);
  return row;
}

export function validateTags(db: DatabaseSync, setId: number, tags: readonly string[]): string[] {
  const clean = cleanTags(tags);
  for (const tag of clean) {
    const found = db.prepare("SELECT 1 AS ok FROM set_tags WHERE set_id = ? AND tag = ? COLLATE NOCASE")
      .get(setId, tag);
    if (found === undefined) throw new Error(`tag "${tag}" is not in this set's vocabulary`);
  }
  return clean;
}
