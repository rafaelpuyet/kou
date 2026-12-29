// The private configuration Grok runs with: nothing of the person's but their sign-in, which the client reads itself.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4FunctionTool, LanguageModelV4Prompt } from "@ai-sdk/provider";
import { processEnv } from "../../env.js";
import { childEnv } from "../../tools/context/context-env.js";
import { currentProviderSessionKey } from "../provider-fetch.js";
import { conversationOf } from "./antigravity-prompt.js";
import { privateFolder } from "./process.js";

type Block = { type: string } & Record<string, unknown>;

const SERVER = "kou";
export const OWN_TOOL = `${SERVER}__`;
export const USE_TOOL = "use_tool";
const NO_IMAGE_TEXT = "[Image extracted from tool result above]";
const KEPT = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE"];
const MAX_RESULT_BYTES = 2_000_000;
const CONFIG = `[cli]
auto_update = false

[features]
telemetry = false
feedback = false
turn_summary = false
title_refresh = false
web_fetch = false

[subagents]
enabled = false

[workflows]
enabled = false

[mcp]
max_output_bytes = ${MAX_RESULT_BYTES}
`;
const SETTINGS = { GROK_DISABLE_AUTOUPDATER: "1", GROK_MAX_RETRIES: "0", GROK_MEMORY: "0", GROK_WORKFLOWS: "0", GROK_SUBAGENTS: "0" };

/** An agent with none of the client's own tools: only the two that reach Kou's. */
export const PROFILE = { name: SERVER, description: "Kou", tools: [USE_TOOL], disallowedTools: ["search_tool"], agentsMd: false, discoverSkills: false, inheritSkills: false };

export interface GrokHome {
  /** An empty folder to work in. */
  work: string;
  env: Record<string, string>;
  /** Writes a conversation as the client keeps its own and returns its id. */
  save: (conversation: { model: string; system: string; messages: LanguageModelV4Prompt }) => Promise<string>;
  remove: (sessionId: string) => void;
}

const inUse = new Set<string>();
/** Folders on their way out: a chat that goes on at once waits for its own. */
const leaving = new Map<string, Promise<void>>();

/** The service finds its cache by this id, so a conversation keeps its own from one message to the next. */
async function sessionIdFor(model: string, system: string, folderOf: (id: string) => string): Promise<string> {
  const key = currentProviderSessionKey();
  const hash = createHash("sha256").update(JSON.stringify([key, model, system])).digest("hex");
  const own = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  if (key !== undefined) await leaving.get(own);
  const id = key === undefined || inUse.has(own) || existsSync(folderOf(own)) ? randomUUID() : own;
  inUse.add(id);
  return id;
}

/** Kept while Kou runs, because the client takes seconds to prepare a new one. */
export function grokHome(): GrokHome {
  const root = realpathSync.native(privateFolder("grok"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(home, "config.toml"), CONFIG, { mode: 0o600 });
  const env = processEnv();
  const folderOf = (sessionId: string): string => join(home, "sessions", encodeURIComponent(work), sessionId);
  return {
    work,
    env: childEnv({
      ...Object.fromEntries(KEPT.map((name) => [name, env[name]])), ...SETTINGS,
      HOME: home, USERPROFILE: home, GROK_HOME: home,
      GROK_AUTH_PATH: env["GROK_AUTH_PATH"] ?? join(env["GROK_HOME"] ?? join(homedir(), ".grok"), "auth.json"),
    }),
    async save({ model, system, messages }) {
      const sessionId = await sessionIdFor(model, system, folderOf);
      const lines = [{ type: "system", content: system }, ...historyOf(messages)];
      const now = new Date().toISOString();
      mkdirSync(folderOf(sessionId), { recursive: true });
      const write = (name: string, content: string): void => writeFileSync(join(folderOf(sessionId), name), content, { mode: 0o600 });
      write("chat_history.jsonl", lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
      // A conversation with a title does not spend a model call on finding one.
      write("summary.json", JSON.stringify({
        info: { id: sessionId, cwd: work }, session_summary: "Kou", generated_title: "Kou", created_at: now, updated_at: now,
        num_messages: lines.length, num_chat_messages: lines.length, current_model_id: model, next_trace_turn: 1, chat_format_version: 1,
      }));
      return sessionId;
    },
    remove: (sessionId) => {
      const gone = rm(folderOf(sessionId), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined).finally(() => {
        inUse.delete(sessionId);
        if (leaving.get(sessionId) === gone) leaving.delete(sessionId);
      });
      leaving.set(sessionId, gone);
    },
  };
}

const textOf = (blocks: Block[]): string => blocks.flatMap((block) => block.type === "text" ? [String(block["text"])] : []).join("\n\n");

function contentOf(blocks: Block[]): Block[] {
  return blocks.map((block) => {
    if (block.type !== "image") return { type: "text", text: String(block["text"]) };
    const { media_type: mediaType, data } = block["source"] as { media_type: string; data: string };
    return { type: "image", url: `data:${mediaType};base64,${data}` };
  });
}

/** Also the new message goes here: in a request the client would obey a word after / and open a path after @. */
function historyOf(messages: LanguageModelV4Prompt): Array<Record<string, unknown>> {
  const { past, now } = conversationOf(messages);
  let asked = 0;
  return [...past, { role: "user", content: now }].flatMap(({ role, content }): Array<Record<string, unknown>> => {
    if (role === "assistant") {
      const calls = content.filter((block) => block.type === "tool_use").map((block) => ({
        id: block["id"], name: USE_TOOL, arguments: JSON.stringify({ tool_name: OWN_TOOL + String(block["name"]), tool_input: block["input"] }),
      }));
      return [{ type: "assistant", content: textOf(content), ...(calls.length > 0 ? { tool_calls: calls } : {}) }];
    }
    const results = content.filter((block) => block.type === "tool_result");
    const images = results.flatMap((result) => contentOf((result["content"] as Block[]).filter((block) => block.type === "image")));
    const said = content.filter((block) => block.type !== "tool_result");
    return [
      ...results.map((result) => ({
        type: "tool_result", tool_call_id: result["tool_use_id"],
        content: `${result["is_error"] === true ? "Error: " : ""}${textOf(result["content"] as Block[])}`,
      })),
      ...images.map((image) => ({ type: "user", content: [{ type: "text", text: NO_IMAGE_TEXT }, image] })),
      ...(said.length > 0 ? [{ type: "user", content: contentOf(said), prompt_index: asked++ }] : []),
    ];
  });
}

/** The client only lets the model reach a tool through one of its own, so the model has to know them beforehand. */
export function systemWith(system: string, tools: LanguageModelV4FunctionTool[]): string {
  if (tools.length === 0) return system;
  const listed = tools.map(({ name, description, inputSchema }) => JSON.stringify({ tool_name: OWN_TOOL + name, description, tool_input: inputSchema }));
  return [
    system,
    `# Calling your tools\n\nYou reach every tool named in these instructions through \`${USE_TOOL}\`: give its \`tool_name\` and its arguments in \`tool_input\`, following the schema below. This list is complete, so there is nothing to search for first. Independent calls can go together in one step.\n\n${listed.join("\n")}`,
  ].join("\n\n");
}
