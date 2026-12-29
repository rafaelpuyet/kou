import { normalizeMcpIdentifier } from "../../mcp/tools.js";
import type { McpCatalogEntry } from "../../mcp/tools.js";

export interface CodemodeInput {
  action: "list" | "describe" | "run";
  server?: string;
  query?: string;
  limit?: number;
  offset?: number;
  tools?: string[];
  code?: string;
}

export function clipDescription(text: string, max = 400): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

export function formatValidationError(error: unknown): string {
  if (error !== null && typeof error === "object" && Array.isArray((error as { issues?: unknown }).issues)) {
    const issues = (error as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues;
    return issues
      .map((issue) => `${(issue.path ?? []).join(".") || "input"}: ${issue.message ?? "invalid"}`)
      .join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function listCatalog(entries: McpCatalogEntry[], input: CodemodeInput) {
  const servers = new Map<string, number>();
  for (const entry of entries) servers.set(entry.server, (servers.get(entry.server) ?? 0) + 1);
  const serverFilter = input.server?.trim();
  const normalizedFilter =
    serverFilter === undefined || serverFilter === "" ? undefined : normalizeMcpIdentifier(serverFilter, "server");
  const terms = (input.query ?? "").toLowerCase().split(/\s+/).filter((term) => term !== "");
  const matching = entries.filter((entry) => {
    if (
      serverFilter !== undefined &&
      serverFilter !== "" &&
      entry.server !== serverFilter &&
      entry.server !== normalizedFilter
    ) {
      return false;
    }
    if (terms.length === 0) return true;
    const haystack = `${entry.server} ${entry.tool} ${entry.description ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  const limit = Math.min(100, Math.max(1, input.limit ?? 50));
  const offset = Math.max(0, input.offset ?? 0);
  return {
    total: matching.length,
    offset,
    limit,
    servers: [...servers].map(([name, tools]) => ({ name, tools })),
    tools: matching.slice(offset, offset + limit).map((entry) => ({
      name: entry.name,
      server: entry.server,
      tool: entry.tool,
      ...(entry.description !== undefined ? { description: clipDescription(entry.description) } : {}),
      ...(entry.readOnly ? { readOnly: true } : {}),
    })),
  };
}

export function describeCatalog(entries: McpCatalogEntry[], names: string[] | undefined) {
  if (names === undefined || names.length === 0) {
    throw new Error('describe requires tools: ["server.tool"] or ["server"]');
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const byServer = new Map<string, McpCatalogEntry[]>();
  for (const entry of entries) {
    const list = byServer.get(entry.server) ?? [];
    list.push(entry);
    byServer.set(entry.server, list);
  }
  const picked: McpCatalogEntry[] = [];
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const raw of names) {
    const key = raw.trim();
    if (key === "") continue;
    const direct = byName.get(key);
    if (direct !== undefined) {
      if (!seen.has(direct.name)) {
        seen.add(direct.name);
        picked.push(direct);
      }
      continue;
    }
    const serverEntries = byServer.get(key) ?? byServer.get(normalizeMcpIdentifier(key, "server"));
    if (serverEntries !== undefined) {
      for (const entry of serverEntries) {
        if (!seen.has(entry.name)) {
          seen.add(entry.name);
          picked.push(entry);
        }
      }
      continue;
    }
    missing.push(raw);
  }
  return {
    tools: picked.map((entry) => ({
      name: entry.name,
      server: entry.server,
      tool: entry.tool,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.readOnly ? { readOnly: true } : {}),
      inputSchema: entry.inputSchema,
      ...(entry.outputSchema !== undefined ? { outputSchema: entry.outputSchema } : {}),
    })),
    ...(missing.length > 0 ? { missing } : {}),
  };
}
