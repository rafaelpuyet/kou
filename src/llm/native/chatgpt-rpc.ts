// Starts ChatGPT's client with nothing of the person's own configuration for coding.
import { mkdtempSync, rm } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processEnv } from "../../env.js";
import { childEnv } from "../../tools/context/context-env.js";
import { nativeError, type NativeFailure } from "./client.js";
import { startProgram } from "./process.js";
import { ProgramRpc, type RpcOptions } from "./rpc.js";

export const failure = (kind: NativeFailure, message: string): Error => nativeError("chatgpt", kind, message);

/** What the person has in their own configuration for coding stays out of these runs. */
const OVERRIDES: Record<string, string> = {
  web_search: '"disabled"',
  "history.persistence": '"none"',
  notify: "[]",
  mcp_servers: "{}",
  project_doc_max_bytes: "0",
  // The harness summarizes the conversation, never the client.
  model_auto_compact_token_limit: "9000000000",
  ...Object.fromEntries([
    "apps", "browser_use", "computer_use", "goals", "hooks", "image_generation", "multi_agent", "plugins",
    "shell_snapshot", "shell_tool", "sleep_tool", "tool_suggest", "unbounded_connection_retries", "view_image",
  ].map((name) => [`features.${name}`, "false"])),
};

function environment(home: string | undefined): Record<string, string> {
  const env = processEnv();
  const kept = ["CODEX_HOME", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE"];
  return childEnv({ ...Object.fromEntries(kept.map((name) => [name, env[name]])), ...(home === undefined ? {} : { CODEX_HOME: home }) });
}

export class ChatgptRpc extends ProgramRpc {
  constructor(
    program: string,
    options: { home?: string | undefined; overrides?: Record<string, string> | undefined },
    onMessage: RpcOptions["onMessage"],
    onEnd: RpcOptions["onEnd"],
  ) {
    const settings = Object.entries({ ...OVERRIDES, ...options.overrides }).flatMap(([name, value]) => ["-c", `${name}=${value}`]);
    const cwd = mkdtempSync(join(tmpdir(), "kou-client-"));
    const child = startProgram(program, ["app-server", ...settings], { env: environment(options.home), cwd });
    child.on("close", () => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => undefined));
    super(child, { client: "chatgpt", label: "ChatGPT's client", onMessage, onEnd });
  }

  /** Returns the version the client reports. */
  async open(): Promise<string> {
    const { userAgent } = await this.call("initialize", {
      clientInfo: { name: "kou", title: "Kou", version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.send({ method: "initialized" });
    return /\/(\d+\.\d+\.\d+)/.exec(String(userAgent))?.[1] ?? "";
  }
}
