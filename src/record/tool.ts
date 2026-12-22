import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import {
  getRecord,
  linkRecords,
  listSets,
  saveRecord,
  saveSet,
  searchRecords,
  unlinkRecords,
} from "./store.js";

interface RecordToolDeps {
  dataDir: string;
}

const ActionEnum = z.enum(["set_save", "set_list", "save", "get", "search", "link", "unlink"]);

const InputSchema = z.object({
  action: ActionEnum.optional().describe("Action to perform (default: search)"),
  set: z.string().min(1).max(120).optional().describe("Set name"),
  description: z.string().max(1000).optional().describe("What this set holds, for set_save"),
  tags: z.array(z.string().min(1).max(40)).max(40).optional()
    .describe("Replaces the whole list: the set's vocabulary in set_save, or the record's tags in save. Send every tag to keep; a tag still used by a record cannot leave the set."),
  ref: z.string().min(1).max(320).optional().describe('Record reference "set/identifier"'),
  raw: z.boolean().optional().describe("With get: return only this record, without neighbors or todos, for editing"),
  identifier: z.string().min(1).max(200).optional()
    .describe("Stable identifier for this entity, unique across sets and fixed after creation"),
  platform: z.string().max(40).optional().describe("Source system that issued the identifier, when relevant"),
  title: z.string().min(1).max(200).optional(),
  content: z.string().max(40_000).optional().describe("Durable Markdown: what changes what kou will do next time"),
  context: z.string().max(40_000).optional()
    .describe("Markdown with dated lines: open matters and what a reader needs to understand them"),
  expectedUpdatedAt: z.string().optional().describe("Update only if the record still has this updatedAt"),
  q: z.string().max(200).optional().describe("Search text in title, content, context or identifier"),
  tag: z.string().max(40).optional().describe("Filter by one tag"),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).optional(),
  to: z.string().min(1).max(320).optional().describe('The other record reference "set/identifier"'),
  type: z.string().min(1).max(60).optional().describe("Verified relationship from ref to target. Reuse an existing type with the same meaning"),
});

type Input = z.infer<typeof InputSchema>;

function fail(error: unknown): { error: string } {
  return { error: error instanceof Error ? error.message : String(error) };
}

export function createRecordTool(deps: RecordToolDeps): Tool {
  return tool({
    description:
      "Reads and writes records. A set holds records and defines their tag vocabulary; set_save and set_list create and list one. " +
      "A record belongs to one set and carries one identifier, unique across every set, plus a title, Markdown content and context, " +
      "tags from that set, and typed links to other records. Creating needs set, identifier and title; an existing record cannot change its identifier. " +
      "Reading a record returns its neighbors complete and the todos that point at it; raw returns only that record for editing. " +
      "A todo may point to a record with set/identifier and reading it returns that record. " +
      "Archive with a tag from the set, not with a separate state. Actions: set_save, set_list, save, get, search, link, unlink.",
    inputSchema: zodSchema(InputSchema),
    execute: async (input: Input) => {
      const action = input.action ?? "search";
      try {
        if (action === "set_save") {
          if (input.set === undefined) return { error: "missing set" };
          return { ok: true, set: await saveSet(deps.dataDir, {
            name: input.set,
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
          }) };
        }

        if (action === "set_list") {
          return { sets: await listSets(deps.dataDir) };
        }

        if (action === "save") {
          const record = await saveRecord(deps.dataDir, {
            ...(input.ref !== undefined ? { ref: input.ref } : {}),
            ...(input.set !== undefined ? { set: input.set } : {}),
            ...(input.identifier !== undefined ? { identifier: input.identifier } : {}),
            ...(input.platform !== undefined ? { platform: input.platform } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.content !== undefined ? { content: input.content } : {}),
            ...(input.context !== undefined ? { context: input.context } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
            ...(input.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
          });
          return { ok: true, record: await getRecord(deps.dataDir, record.ref) };
        }

        if (action === "get") {
          if (input.ref === undefined) return { error: "missing ref" };
          const record = await getRecord(deps.dataDir, input.ref, input.raw === true
            ? { withLinks: false, withTodos: false }
            : {});
          return record === undefined ? { error: `record not found: ${input.ref}` } : { ok: true, record };
        }

        if (action === "search") {
          const result = await searchRecords(deps.dataDir, {
            ...(input.q !== undefined ? { q: input.q } : {}),
            ...(input.set !== undefined ? { set: input.set } : {}),
            ...(input.tag !== undefined ? { tag: input.tag } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
          });
          const offset = input.offset ?? 0;
          const next = offset + result.records.length;
          return { total: result.total, records: result.records, ...(next < result.total ? { nextOffset: next } : {}) };
        }

        if (action === "link" || action === "unlink") {
          if (input.ref === undefined || input.to === undefined || input.type === undefined) {
            return { error: "link needs ref, to and type" };
          }
          if (action === "link") {
            await linkRecords(deps.dataDir, input.ref, input.to, input.type);
            return { ok: true, from: input.ref, to: input.to, type: input.type };
          }
          const removed = await unlinkRecords(deps.dataDir, input.ref, input.to, input.type);
          return { ok: true, removed };
        }

        return { error: `unrecognized action: ${action}` };
      } catch (error) {
        return fail(error);
      }
    },
  });
}
