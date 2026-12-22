import type { Tool } from "ai";
import { z } from "zod";
import { actionTool } from "./action-tool.js";
import { createMemorySearchTool, searchQuery } from "../memory/search/tool.js";
import { createMemoryTools } from "../memory/tools.js";
import { createManualTools } from "../manual/tools.js";
import type { ToolContext } from "./context/context-types.js";

export function createDomainTools(ctx: ToolContext): { memory: Tool; manual: Tool } {
  const memoryTools = createMemoryTools(ctx);
  const manualTools = createManualTools(ctx);
  const memory = actionTool({
    description:
      "Your memory notes. Search with query, exact keyword terms, semantic phrasings or regex patterns. `list` browses a folder, `read` opens a note (raw for the stored Markdown and version), " +
      "`write` creates or replaces it, `move` renames its path and `delete` removes it. Read before editing or deleting; pass the version when you have it.",
    schema: z.object({
      action: z.enum(["search", "list", "read", "write", "move", "delete"]),
      ...searchQuery.shape,
      path: z.string().optional().describe("list/read/write/move/delete: note or folder path"),
      to: z.string().optional().describe("move: destination path"),
      content: z.string().optional().describe("write: full Markdown"),
      raw: z.boolean().optional().describe("read: stored Markdown and version"),
      version: z.string().optional().describe("write/delete: version from a raw read"),
      limit: z.number().int().min(1).max(50).optional().describe("search: maximum results"),
    }),
    actions: {
      search: createMemorySearchTool(ctx),
      list: memoryTools["memory_list"],
      read: memoryTools["memory_read"],
      write: memoryTools["memory_write"],
      move: memoryTools["memory_move"],
      delete: memoryTools["memory_delete"],
    },
    args: (input) => {
      switch (input.action) {
        case "search": return input;
        case "list": return { path: input.path };
        case "read": return { path: input.path, raw: input.raw };
        case "write": return { path: input.path, content: input.content, version: input.version };
        case "move": return { path: input.path, to: input.to };
        default: return { path: input.path, version: input.version };
      }
    },
  });
  const manual = actionTool({
    description:
      "The owner's manual. `search` finds cards by ID, route, meaning, keywords or regex, `list` browses a route, `read` opens a document, `write` creates or replaces one, " +
      "`move` changes its route and `delete` removes it. Start with list or search; open a document only when its card says it applies.",
    schema: z.object({
      action: z.enum(["search", "list", "read", "write", "move", "delete"]),
      ...searchQuery.shape,
      path: z.string().optional().describe("list: route to browse"),
      id: z.string().optional().describe("read/write/move/delete: document id"),
      route: z.string().optional().describe("write/move: route in the tree"),
      kind: z.string().optional().describe("write: info or situation"),
      body: z.string().optional().describe("write: document body"),
      covers: z.string().optional().describe("write: what a situation covers"),
      doesNotCover: z.string().optional().describe("write: what it excludes"),
      requires: z.array(z.string()).optional().describe("write: document ids it requires"),
      allowDrop: z.array(z.string()).optional().describe("write: requirements intentionally dropped"),
      content: z.string().optional().describe("write: full Markdown"),
      raw: z.boolean().optional().describe("read: stored source for editing"),
      version: z.number().int().optional().describe("write/move/delete: version you read"),
    }),
    actions: {
      search: manualTools["manual_search"],
      list: manualTools["manual_list"],
      read: manualTools["manual_read"],
      write: manualTools["manual_write"],
      move: manualTools["manual_move"],
      delete: manualTools["manual_delete"],
    },
    args: (input) => {
      switch (input.action) {
        case "search": return input;
        case "list": return { path: input.path };
        case "read": return { id: input.id, raw: input.raw };
        case "write": return { id: input.id, route: input.route, kind: input.kind, body: input.body, covers: input.covers, doesNotCover: input.doesNotCover, requires: input.requires, allowDrop: input.allowDrop, content: input.content, version: input.version };
        case "move": return { id: input.id, route: input.route, version: input.version };
        default: return { id: input.id, version: input.version };
      }
    },
  });
  return { memory, manual };
}
