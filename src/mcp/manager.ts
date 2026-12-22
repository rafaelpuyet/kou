// MCP client manager (official @modelcontextprotocol/sdk): connects to the
// configured servers over stdio or streamable HTTP and discovers their tools for
// the codemode catalog. Connection failures are isolated per server: a server
// that is down keeps its tools and answers with a readable error.
import { log } from "../logger.js";
import { childEnv } from "../tools/context/context.js";
import type { McpToolDescriptor } from "./tools.js";
import type { McpServerConfig } from "./config.js";

// JSON-RPC codes the SDK raises when the transport itself died, not when a
// reachable server answered with an error. Kept as literals so the manager does
// not load the SDK at module scope (the client is imported lazily, per connect).
const MCP_CONNECTION_CLOSED = -32000;
const MCP_REQUEST_TIMEOUT = -32001;
// One first try plus one retry: the decided policy is "insist once, never loop".
const CONNECT_ATTEMPTS = 2;
/** A server that accepts the socket and never answers costs this much per attempt,
 * not the SDK's 60 s default: boot waits for every server, one after another. */
const CONNECT_TIMEOUT_MS = 10_000;
// Failures that mean "the server did not answer", never "the server said no".
// A JSON-RPC error from a reachable server is not in this set.
const UNREACHABLE_SYSTEM_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

interface McpClientLike {
  callTool(
    params: { name: string; arguments: Record<string, unknown> },
    resultSchema?: undefined,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

interface McpServerState {
  cfg: McpServerConfig;
  client?: McpClientLike;
  close?: () => Promise<void>;
  /** Shared by parallel calls, so a server is never started twice. */
  connecting?: Promise<void>;
  /** Last successfully discovered tools. Kept when a later connection fails so a
   * server that goes down does not make its tools disappear from the agent. */
  catalog: McpToolDescriptor[];
}

/** True only for a transport failure (no response, timeout, dropped socket).
 * A server that answered — even with a JSON-RPC error — is not a connection
 * failure: that error is returned untouched, without reconnecting. */
function isConnectionError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown };
  if (e.name === "McpError") {
    return e.code === MCP_CONNECTION_CLOSED || e.code === MCP_REQUEST_TIMEOUT;
  }
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  // Node system errors carry a string code; the HTTP transport's own error
  // carries the numeric status, where >= 500 is the endpoint failing.
  if (typeof e.code === "string") return UNREACHABLE_SYSTEM_CODES.has(e.code);
  if (typeof e.code === "number") return e.code >= 500;
  // `fetch` rejects with a bare TypeError ("fetch failed") when the host is down.
  return err instanceof TypeError;
}

/** A restarted HTTP server answers 404 to a session it no longer knows: the call did not run. */
function isSessionLost(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown } | null;
  return e?.name !== "McpError" && e?.code === 404;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function unreachable(server: string, err: unknown): string {
  return (
    `MCP server "${server}" is not responding (${describe(err)}). ` +
    "Its tools stay available; call again once the server is back."
  );
}

export class McpManager {
  private readonly servers = new Map<string, McpServerState>();

  /** Connects to every configured server. A server that fails is retried once
   * and then kept: its last known tools stay registered and answer with a
   * readable error until it is back. */
  async connect(configs: McpServerConfig[]): Promise<void> {
    for (const cfg of configs) {
      const state = this.stateFor(cfg);
      try {
        await this.connectShared(state);
        log.info(`[mcp] ${cfg.name}: connected (${state.catalog.length} tools)`);
      } catch (err) {
        const kept = state.catalog.length;
        log.warn(
          `[mcp] ${cfg.name}: not connected (${describe(err)})` +
            (kept > 0 ? `; keeping ${kept} tool(s) from the last successful connection` : ""),
        );
      }
    }
  }

  /** Raw descriptors for the codemode catalog (names normalized by buildMcpCatalog). */
  catalog(): McpToolDescriptor[] {
    return this.descriptors();
  }

  inventory() {
    return [...this.servers].map(([name, state]) => ({
      name,
      active: state.client !== undefined,
      tools: state.catalog.map((tool) => tool.name),
    }));
  }

  toolCount(): number {
    return this.descriptors().length;
  }

  async close(): Promise<void> {
    for (const state of this.servers.values()) {
      if (state.close !== undefined) await state.close().catch(() => undefined);
      state.client = undefined;
      state.close = undefined;
    }
    this.servers.clear();
  }

  private stateFor(cfg: McpServerConfig): McpServerState {
    const existing = this.servers.get(cfg.name);
    if (existing !== undefined) {
      existing.cfg = cfg;
      return existing;
    }
    const state: McpServerState = { cfg, catalog: [] };
    this.servers.set(cfg.name, state);
    return state;
  }

  private descriptors(): McpToolDescriptor[] {
    return [...this.servers.values()].flatMap((s) => s.catalog);
  }

  /** One connection attempt: handshake plus tool discovery. */
  private async connectOnce(state: McpServerState): Promise<void> {
    const cfg = state.cfg;
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    let transport: unknown;
    if (cfg.transport === "stdio") {
      const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
      transport = new StdioClientTransport({
        command: cfg.command as string,
        args: cfg.args ?? [],
        ...(cfg.env !== undefined ? { env: childEnv(cfg.env) } : {}),
        ...(cfg.cwd !== undefined ? { cwd: cfg.cwd } : {}),
      });
    } else {
      const { StreamableHTTPClientTransport } = await import(
        "@modelcontextprotocol/sdk/client/streamableHttp.js"
      );
      transport = new StreamableHTTPClientTransport(new URL(cfg.url as string), {
        ...(cfg.headers !== undefined ? { requestInit: { headers: cfg.headers } } : {}),
      });
    }
    const client = new Client({ name: "kou", version: "0.1.0" }, { capabilities: {} });
    let connected = false;
    try {
      await client.connect(transport as never, { timeout: CONNECT_TIMEOUT_MS });
      connected = true;
      const listed = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
      const previousClose = state.close;
      const current = client as unknown as McpClientLike;
      client.onclose = () => {
        if (state.client !== current) return;
        state.client = undefined;
        state.close = undefined;
      };
      state.client = current;
      state.close = () => client.close();
      state.catalog = (listed.tools ?? []).map((t) => ({
        server: cfg.name,
        name: t.name,
        ...(t.description !== undefined ? { description: t.description } : {}),
        ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
        ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
        ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
        call: (args, options) =>
          this.invoke(cfg.name, t.name, args, t.annotations?.readOnlyHint === true, options?.abortSignal),
      }));
      if (previousClose !== undefined) await previousClose().catch(() => undefined);
    } catch (err) {
      // A client that connected but failed later (e.g. listTools) would be
      // orphaned: its stdio child would outlive the failure.
      if (connected) await client.close().catch(() => undefined);
      throw err;
    }
  }

  private connectShared(state: McpServerState): Promise<void> {
    state.connecting ??= this.connectWithRetry(state).finally(() => {
      state.connecting = undefined;
    });
    return state.connecting;
  }

  /** Retries a connection once on a transport failure; a server error is not
   * retried, because insisting cannot change the answer. */
  private async connectWithRetry(state: McpServerState): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt += 1) {
      try {
        await this.connectOnce(state);
        return;
      } catch (err) {
        lastError = err;
        if (!isConnectionError(err)) break;
        if (attempt + 1 < CONNECT_ATTEMPTS) {
          log.warn(`[mcp] ${state.cfg.name}: retrying connection after ${describe(err)}`);
        }
      }
    }
    throw lastError;
  }

  /** A live client for the server, connecting on demand: a server that was down
   * at boot is retried once here the first time one of its tools is called. */
  private async ensureClient(state: McpServerState): Promise<McpClientLike> {
    if (state.client !== undefined) return state.client;
    try {
      await this.connectShared(state);
    } catch (err) {
      throw new Error(unreachable(state.cfg.name, err));
    }
    if (state.client === undefined) throw new Error(unreachable(state.cfg.name, "no connection"));
    return state.client;
  }

  /** Runs one tool on its server. A dropped connection is reconnected once and
   * the call retried once; a server error travels back untouched. */
  private async invoke(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    readOnly: boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const state = this.servers.get(server);
    if (state === undefined) throw new Error(`MCP server "${server}" is not configured`);
    const client = await this.ensureClient(state);
    const requestOptions = signal === undefined ? undefined : { signal };
    const aborted = (): boolean => signal?.aborted === true;
    try {
      return await client.callTool({ name: tool, arguments: args }, undefined, requestOptions);
    } catch (err) {
      if (aborted()) throw err;
      const sessionLost = isSessionLost(err);
      if (!sessionLost && !isConnectionError(err)) throw err;
      await this.dropClient(state, client);
      // Retrying a tool that may have already run would run it twice: only a declared
      // read-only call, or one the server refused without running, is safe to repeat.
      if (!readOnly && !sessionLost) {
        throw new Error(
          `MCP server "${server}" is not responding (${describe(err)}) while running "${tool}". ` +
            "It was not retried because the tool is not declared read-only: it may have run, " +
            "so check its effect before calling again.",
        );
      }
      const reconnected = await this.ensureClient(state);
      try {
        return await reconnected.callTool({ name: tool, arguments: args }, undefined, requestOptions);
      } catch (retryErr) {
        if (isConnectionError(retryErr) && !aborted()) {
          await this.dropClient(state, reconnected);
          throw new Error(unreachable(server, retryErr));
        }
        throw retryErr;
      }
    }
  }

  private async dropClient(state: McpServerState, failed: McpClientLike): Promise<void> {
    // A parallel call may have reconnected already; its client stays.
    if (state.client !== failed) return;
    const close = state.close;
    state.client = undefined;
    state.close = undefined;
    if (close !== undefined) await close().catch(() => undefined);
  }
}
