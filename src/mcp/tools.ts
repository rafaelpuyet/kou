// MCP descriptors and the normalized catalog that codemode exposes. External names are
// normalized to code-friendly snake_case identifiers once, here, so list, describe and
// generated code all agree; the original names are kept for the real call.
import { log } from "../logger.js";
import { MCP_FILTERED_TOOLS_POLICY } from "../tools/policy.js";
import { CODEMODE_CORE_TOOL_NAMES } from "../tools/codemode/constants.js";

/** The MCP `ToolAnnotations` hints kou reads. */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  [key: string]: unknown;
}

export interface McpToolCallOptions {
  abortSignal?: AbortSignal;
}

export interface McpToolDescriptor {
  server: string;
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: McpToolAnnotations;
  call: (args: Record<string, unknown>, options?: McpToolCallOptions) => Promise<unknown>;
}

/** One external tool as codemode sees it: normalized names plus the raw call. */
export interface McpCatalogEntry {
  /** Normalized server and tool identifiers, unique across the catalog. */
  server: string;
  tool: string;
  /** `${server}.${tool}`: the name used in list, describe and code. */
  name: string;
  originalServer: string;
  originalTool: string;
  description?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  readOnly: boolean;
  call: (args: Record<string, unknown>, options?: McpToolCallOptions) => Promise<unknown>;
}

const RESERVED_IDENTIFIERS = new Set(["__proto__", "prototype", "constructor"]);

/** Code-friendly snake_case identifier: lowercase ASCII letters, digits and underscores. */
export function normalizeMcpIdentifier(raw: string, fallback: string): string {
  let out = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (out === "") out = fallback;
  if (/^[0-9]/.test(out)) out = `_${out}`;
  if (RESERVED_IDENTIFIERS.has(out)) out = `${out}_`;
  return out;
}

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let suffix = 2;
  while (taken.has(`${base}_${suffix}`)) suffix += 1;
  const name = `${base}_${suffix}`;
  taken.add(name);
  return name;
}

/** Builds the normalized catalog. Core tool names stay reserved for `tools.<core>`, and
 *  colliding normalized names get a deterministic numeric suffix. */
export function buildMcpCatalog(descriptors: readonly McpToolDescriptor[]): McpCatalogEntry[] {
  const filtered = new Set(MCP_FILTERED_TOOLS_POLICY);
  const takenServers = new Set(CODEMODE_CORE_TOOL_NAMES);
  const serverNames = new Map<string, string>();
  const takenTools = new Map<string, Set<string>>();
  const out: McpCatalogEntry[] = [];
  for (const d of descriptors) {
    const normalizedTool = normalizeMcpIdentifier(d.name, "tool");
    if (filtered.has(d.name) || filtered.has(normalizedTool)) continue;
    let server = serverNames.get(d.server);
    if (server === undefined) {
      server = uniqueName(normalizeMcpIdentifier(d.server, "server"), takenServers);
      serverNames.set(d.server, server);
      takenTools.set(server, new Set());
    }
    const tool = uniqueName(normalizedTool, takenTools.get(server)!);
    if (tool !== normalizedTool) {
      log.warn(
        `[mcp] tool name collision: ${d.server}/${d.name} -> ${server}.${tool} (renamed to keep it reachable)`,
      );
    }
    out.push({
      server,
      tool,
      name: `${server}.${tool}`,
      originalServer: d.server,
      originalTool: d.name,
      ...(d.description !== undefined ? { description: d.description } : {}),
      inputSchema: d.inputSchema ?? { type: "object", properties: {} },
      ...(d.outputSchema !== undefined ? { outputSchema: d.outputSchema } : {}),
      readOnly: d.annotations?.readOnlyHint === true,
      call: d.call,
    });
  }
  return out;
}
