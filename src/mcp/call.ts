// One-shot MCP tool call over Streamable HTTP: connect, call the named tool, close.
export interface McpToolCall {
  url: string;
  name: string;
  args: Record<string, unknown>;
  /** Per-request timeout in ms, applied to both the handshake and the call. */
  timeoutMs: number;
  /** Optional bearer token for the remote server. */
  apiKey?: string;
}

export async function callMcpToolOnce(call: McpToolCall): Promise<unknown> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );
  const transport = new StreamableHTTPClientTransport(new URL(call.url), {
    ...(call.apiKey !== undefined && call.apiKey !== ""
      ? { requestInit: { headers: { authorization: `Bearer ${call.apiKey}` } } }
      : {}),
  });
  const client = new Client({ name: "kou", version: "0.1.0" }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: call.timeoutMs });
    return await client.callTool({ name: call.name, arguments: call.args }, undefined, {
      timeout: call.timeoutMs,
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}
