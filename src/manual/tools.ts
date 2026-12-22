import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { gated, type ToolContext } from "../tools/context/context.js";
import { withPathLock } from "../atomic.js";
import { createManualSearchTool } from "./search.js";
import {
  closure,
  loadDocs,
  manualDir,
  referrers,
  removeDoc,
  render,
  saveDoc,
  writeReasons,
  type ManualDoc,
} from "./store.js";

const Route = z.string().min(1).max(200).describe("Route in the tree, segments separated by ' > '");

function segments(route: string): string[] {
  return route.split(">").map((s) => s.trim()).filter((s) => s !== "");
}

function card(doc: ManualDoc): string {
  return doc.covers ?? "";
}

/**
 * The manual as five verbs: list the tree, read a document with what it requires, and write,
 * move or delete one. Everything else is text the owner wrote.
 */
export function createManualTools(ctx: ToolContext): Record<string, Tool> {
  const list = tool({
    description:
      "Lists the manual at a route: the folders inside it and the documents it holds, each with the " +
      "line saying what it covers. Start here; open a document only when its card says it applies.",
    inputSchema: zodSchema(
      z.object({ path: z.string().max(200).optional().describe("Route inside the manual (default: the root)") }),
    ),
    execute: (input: { path?: string }) =>
      gated("manual", ctx, { ...input, action: "list" }, async () => {
        const docs = await loadDocs(ctx.dataDir);
        const at = segments(input.path ?? "").join(" > ");
        const depth = at === "" ? 0 : segments(at).length;
        const folders = new Map<string, number>();
        const documents: Array<{ id: string; kind: string; covers: string; doesNotCover: string }> = [];
        for (const doc of docs.values()) {
          const parts = segments(doc.route);
          const folder = parts.slice(0, -1).join(" > ");
          if (folder === at) {
            documents.push({
              id: doc.id,
              kind: doc.kind,
              covers: card(doc),
              doesNotCover: doc.doesNotCover ?? "",
            });
            continue;
          }
          if (at !== "" && !folder.startsWith(`${at} > `)) continue;
          const name = parts.slice(0, depth + 1).join(" > ");
          folders.set(name, (folders.get(name) ?? 0) + 1);
        }
        if (at !== "" && folders.size === 0 && documents.length === 0) {
          throw new Error(`nothing in the manual at ${at}`);
        }
        return {
          path: at === "" ? "/" : at,
          folders: [...folders.entries()].map(([path, count]) => ({ path, documents: count })),
          documents,
          total: docs.size,
          ...(folders.size === 0 && at === "" && docs.size === 0
            ? { note: "the manual is empty: write the first document with manual (action write)" }
            : {}),
        };
      }),
  });

  const read = tool({
    description:
      "Reads one document. By default it returns the document with everything it requires already " +
      "inlined, in order and once each, plus whether the closure is complete. With raw it returns " +
      "the document as stored, links intact — that is what you edit.",
    inputSchema: zodSchema(
      z.object({
        id: z.string().min(1).max(120).describe("Document id"),
        raw: z.boolean().default(false).describe("Return the document as stored, for editing"),
      }),
    ),
    execute: (input: { id: string; raw?: boolean }) =>
      gated("manual", ctx, { ...input, action: "read" }, async () => {
        const docs = await loadDocs(ctx.dataDir);
        const doc = docs.get(input.id);
        if (doc === undefined) throw new Error(`no document ${input.id}`);
        if (input.raw === true) {
          return {
            id: doc.id,
            version: doc.version,
            kind: doc.kind,
            route: doc.route,
            requires: doc.requires,
            covers: doc.covers ?? "",
            doesNotCover: doc.doesNotCover ?? "",
            body: doc.body,
          };
        }
        const result = closure(docs, doc.id);
        const text = result.documents.map(render).join("\n\n");
        return {
          id: doc.id,
          version: doc.version,
          documents: result.documents.map((d) => d.id),
          complete: result.omitted.length === 0,
          text,
          omitted: result.omitted,
          ...(result.omitted.length === 0
            ? {}
            : {
                note:
                  "the closure is incomplete: do not answer from this text. Read the omitted documents, or ask for what is missing.",
              }),
        };
      }),
  });

  const DocId = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "id may only contain letters, digits, dot, dash and underscore");

  const write = tool({
    description:
      "Creates or replaces a document. A document needs an id, a route in the tree, a body, and — if " +
      "it is a situation — a line saying what it covers and what it does not. Replacing one requires " +
      "the version you read; the manual refuses a stale one and refuses a body that already carries " +
      "expanded text.",
    inputSchema: zodSchema(
      z.object({
        id: DocId,
        route: Route,
        kind: z.enum(["info", "situation"]).default("info"),
        body: z.string().min(1).max(20_000).describe("The text, with its [[id]] references intact"),
        covers: z.string().max(400).optional().describe("What this covers; required for a situation"),
        doesNotCover: z.string().max(400).optional().describe("What this does not cover, and where that is handled"),
        requires: z.array(z.string().min(1).max(120)).max(30).default([]),
        version: z.number().int().positive().optional().describe("Version you read; required to replace"),
        allowDrop: z.array(z.string().min(1).max(120)).max(30).default([])
          .describe("Requirement ids you are removing on purpose"),
      }),
    ),
    execute: (input: {
      id: string;
      route: string;
      kind?: "info" | "situation";
      body: string;
      covers?: string;
      doesNotCover?: string;
      requires?: string[];
      version?: number;
      allowDrop?: string[];
    }) =>
      gated(
        "manual",
        ctx,
        { action: "write", id: input.id, route: input.route },
        async () =>
          withPathLock(manualDir(ctx.dataDir), async () => {
            const docs = await loadDocs(ctx.dataDir);
            const current = docs.get(input.id);
            const kind = input.kind ?? "info";
            if (kind === "situation" && (input.covers ?? "").trim() === "") {
              throw new Error("a situation needs covers: the line that says when it applies");
            }
            if (segments(input.route).length < 2) {
              throw new Error("the route needs at least 'category > name'");
            }
            const next: ManualDoc = {
              id: input.id,
              kind,
              state: current?.state ?? "current",
              route: input.route,
              since: current?.since ?? new Date().toISOString().slice(0, 10),
              version: (current?.version ?? 0) + 1,
              requires: input.requires ?? [],
              ...(input.covers === undefined ? {} : { covers: input.covers.trim() }),
              ...(input.doesNotCover === undefined ? {} : { doesNotCover: input.doesNotCover.trim() }),
              body: input.body.trim(),
              file: current?.file ?? `${input.id.toLowerCase()}.md`,
            };
            const reasons = writeReasons(docs, next, input.version, input.allowDrop ?? []);
            if (reasons.length > 0) throw new Error(`refused: ${reasons.join("; ")}`);
            await saveDoc(ctx.dataDir, next);
            return { ok: true, id: next.id, version: next.version, route: next.route };
          }),
      ),
  });

  const move = tool({
    description: "Moves a document to another route in the tree. Every document that requires it keeps pointing at it.",
    inputSchema: zodSchema(
      z.object({ id: z.string().min(1).max(120), route: Route, version: z.number().int().positive().optional() }),
    ),
    execute: (input: { id: string; route: string; version?: number }) =>
      gated(
        "manual",
        ctx,
        { action: "move", id: input.id, route: input.route },
        async () =>
          withPathLock(manualDir(ctx.dataDir), async () => {
            const docs = await loadDocs(ctx.dataDir);
            const doc = docs.get(input.id);
            if (doc === undefined) throw new Error(`no document ${input.id}`);
            if (input.version !== undefined && doc.version !== input.version) {
              throw new Error(`stale version: the document is at ${doc.version}, not ${input.version}`);
            }
            const target = segments(input.route);
            if (target.length < 2) throw new Error("the route needs at least 'category > name'");
            const categories = new Set([...docs.values()].flatMap((d) => segments(d.route).slice(0, 1)));
            if (!categories.has(target[0]!)) {
              throw new Error(`no category ${target[0]}: create the document there instead, or use an existing category`);
            }
            doc.route = input.route;
            doc.version += 1;
            await saveDoc(ctx.dataDir, doc);
            return { ok: true, id: doc.id, route: doc.route, version: doc.version };
          }),
      ),
  });

  const remove = tool({
    description:
      "Deletes a document. It refuses while another document requires it: repair those first, then delete.",
    inputSchema: zodSchema(
      z.object({ id: z.string().min(1).max(120), version: z.number().int().positive().optional() }),
    ),
    execute: (input: { id: string; version?: number }) =>
      gated(
        "manual",
        ctx,
        { action: "delete", id: input.id },
        async () =>
          withPathLock(manualDir(ctx.dataDir), async () => {
            const docs = await loadDocs(ctx.dataDir);
            const doc = docs.get(input.id);
            if (doc === undefined) throw new Error(`no document ${input.id}`);
            if (input.version !== undefined && doc.version !== input.version) {
              throw new Error(`stale version: the document is at ${doc.version}, not ${input.version}`);
            }
            const used = referrers(docs, doc.id);
            if (used.length > 0) {
              throw new Error(`refused: ${used.join(", ")} still require ${doc.id}; repair them first`);
            }
            await removeDoc(ctx.dataDir, doc);
            return { ok: true, deleted: doc.id };
          }),
      ),
  });

  return {
    manual_list: list,
    manual_search: createManualSearchTool(ctx),
    manual_read: read,
    manual_write: write,
    manual_move: move,
    manual_delete: remove,
  };
}
