// Offers the harness tools to one run of a client over MCP on the loopback interface.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { LanguageModelV4FunctionTool, LanguageModelV4ToolResultOutput } from "@ai-sdk/provider";
import { fileText, imageOf, isFailure, outputText } from "./claude-history.js";
import type { NativeToolResult } from "./client.js";

const SERVER = "kou";
const PREFIX = `mcp__${SERVER}__`;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** The most the client keeps in the conversation instead of a file. */
const MAX_RESULT_CHARS = 500_000;
/** The client cuts the middle of a longer error, but not of a result. */
const MAX_ERROR_CHARS = 10_000;
/** A person may take long to approve: the waiting request shows it is alive. */
const KEEP_ALIVE_MS = 15_000;

export const clientToolName = (name: string): string => PREFIX + name.replace(/[^a-zA-Z0-9_-]/g, "_");

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

function resultOf(output: LanguageModelV4ToolResultOutput): { content: Content[]; isError?: true } {
  if (output.type === "content") {
    return { content: output.value.flatMap((part): Content[] => {
      if (part.type === "text") return [{ type: "text", text: part.text }];
      if (part.type !== "file") return [];
      const image = imageOf(part);
      return [image === undefined ? { type: "text", text: fileText(part) } : { type: "image", data: image.data, mimeType: image.mediaType }];
    }) };
  }
  const text = outputText(output);
  if (!isFailure(output)) return { content: [{ type: "text", text }] };
  return text.length > MAX_ERROR_CHARS
    ? { content: [{ type: "text", text: `Error: ${text}` }] }
    : { content: [{ type: "text", text }], isError: true };
}

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

interface Answer {
  promise: Promise<LanguageModelV4ToolResultOutput>;
  resolve: (output: LanguageModelV4ToolResultOutput) => void;
}

export interface ToolServer {
  url: string;
  token: string;
  config: (tokenVariable: string) => string;
  /** The harness name of a tool the client asked for. */
  nameOf: (clientName: string) => string;
  answer: (results: NativeToolResult[]) => void;
  close: () => void;
}

/** `onCall` names a call of a client that does not send its id along. */
export async function serveTools(
  tools: LanguageModelV4FunctionTool[],
  onCall?: (name: string, input: unknown) => string | undefined,
): Promise<ToolServer> {
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const names = new Map(tools.map((tool) => [clientToolName(tool.name), tool.name]));
  const answers = new Map<string, Answer>();
  const answerFor = (id: string): Answer => {
    let known = answers.get(id);
    if (known === undefined) {
      let resolve!: Answer["resolve"];
      const promise = new Promise<LanguageModelV4ToolResultOutput>((settle) => { resolve = settle; });
      known = { promise, resolve };
      answers.set(id, known);
    }
    return known;
  };
  let host = "";

  const allowed = (req: IncomingMessage): boolean => {
    const given = Buffer.from(req.headers.authorization ?? "");
    return req.headers.host === host && req.headers.origin === undefined
      && given.length === expected.length && timingSafeEqual(given, expected);
  };

  const callTool = async (id: unknown, params: Record<string, unknown>, res: ServerResponse): Promise<void> => {
    const callId = (params["_meta"] as Record<string, unknown> | undefined)?.["claudecode/toolUseId"]
      ?? onCall?.(String(params["name"]), params["arguments"] ?? {});
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const send = (message: object): void => { res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`); };
    if (typeof callId !== "string") {
      send({ id, error: { code: -32602, message: "unknown call" } });
      res.end();
      return;
    }
    res.write(": waiting\n\n");
    const alive = setInterval(() => res.write(": waiting\n\n"), KEEP_ALIVE_MS);
    res.on("close", () => clearInterval(alive));
    const output = await answerFor(callId).promise;
    clearInterval(alive);
    if (res.destroyed) return;
    send({ id, result: resultOf(output) });
    res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!allowed(req)) { res.writeHead(403).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const message = await bodyOf(req) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    if (message.method === "tools/call") { await callTool(message.id, message.params ?? {}, res); return; }
    const result = message.method === "initialize"
      ? { protocolVersion: message.params?.["protocolVersion"], capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "1" } }
      : message.method === "tools/list"
        ? { tools: tools.map(({ name, description, inputSchema }) => ({
          name, description: description ?? "", inputSchema, _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS },
        })) }
        : message.method === "ping" ? {} : undefined;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result === undefined ? { error: { code: -32601, message: "unknown method" } } : { result }) }));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `http://${host}/mcp`;
  return {
    url,
    token,
    config: (variable) => JSON.stringify({ mcpServers: { [SERVER]: { type: "http", url, headers: { authorization: `Bearer \${${variable}}` } } } }),
    nameOf: (clientName) => names.get(clientName) ?? (clientName.startsWith(PREFIX) ? clientName.slice(PREFIX.length) : clientName),
    answer: (results) => { for (const result of results) answerFor(result.id).resolve(result.output); },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
