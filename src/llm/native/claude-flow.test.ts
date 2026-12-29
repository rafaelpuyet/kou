// The installed Claude Code answers through the harness: a stand-in program speaks its protocol.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { jsonSchema, stepCountIs, tool } from "ai";
import type { LanguageModel, ModelMessage, ToolSet } from "ai";
import { runOnce } from "../loop.js";
import { withDir } from "../../testing/tmp.js";
import { createClaudeClient } from "./claude.js";
import { nativeModel } from "./model.js";

const IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Prints one scripted model call after another, and asks the harness for each tool in between. */
const PROGRAM = `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const { calls = [], account, usage } = JSON.parse(readFileSync(new URL("./script.json", import.meta.url)));
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const seen = { args, env: Object.keys(process.env), results: [], pid: process.pid };
const save = () => writeFileSync(new URL("./seen.json", import.meta.url), JSON.stringify(seen));
if (args[0] === "--version") { console.log("9.8.7 (Example)"); process.exit(); }
if (args[0] === "auth") { console.log(JSON.stringify(account)); process.exit(); }
if (!args.includes("--system-prompt-file")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { request_id, request } = JSON.parse(line);
    out({ type: "control_response", response: { subtype: "success", request_id, response: request.subtype === "get_usage" ? usage : {} } });
  }
  process.exit();
}
seen.system = readFileSync(flag("--system-prompt-file"), "utf8");
seen.files = flag("--system-prompt-file");
if (args.includes("--resume")) seen.past = readFileSync(flag("--resume"), "utf8").trim().split("\\n").map((line) => JSON.parse(line));
const config = args.includes("--mcp-config") ? JSON.parse(flag("--mcp-config").replace(/\\$\\{(\\w+)\\}/g, (_all, name) => process.env[name])).mcpServers.kou : undefined;
const rpc = async (method, params, headers = {}) => {
  const res = await fetch(config.url, { method: "POST", headers: { ...config.headers, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.text();
  return res.ok ? JSON.parse(body.split("\\n").find((line) => line.startsWith("data: "))?.slice(6) ?? body).result : res.status;
};
for await (const line of createInterface({ input: process.stdin })) {
  seen.now = JSON.parse(line).message.content;
  if (config) {
    seen.tools = (await rpc("tools/list")).tools.map((tool) => tool.name);
    seen.stranger = [await rpc("tools/list", {}, { authorization: "Bearer other" }), await rpc("tools/list", {}, { origin: "http://example.com" })];
  }
  save();
  for (const { text, tools = [], stop, messages = [] } of calls) {
    for (const message of messages) out(message);
    if (messages.length) continue;
    const event = (type, rest) => out({ type: "stream_event", event: { type, ...rest } });
    event("message_start", { message: { usage: { input_tokens: 7, cache_read_input_tokens: 3 } } });
    if (text) event("content_block_delta", { delta: { type: "text_delta", text } });
    for (const { id, name, input } of tools) {
      event("content_block_start", { content_block: { type: "tool_use", id, name: "mcp__kou__" + name } });
      for (const part of JSON.stringify(input).split(/(?<=:)/)) event("content_block_delta", { delta: { type: "input_json_delta", partial_json: part } });
      event("content_block_stop", {});
    }
    event("message_delta", { delta: { stop_reason: stop ?? (tools.length ? "tool_use" : "end_turn") }, usage: { output_tokens: 9 } });
    event("message_stop", {});
    for (const { id, name, input } of tools) {
      seen.results.push(await rpc("tools/call", { name, arguments: input, _meta: { "claudecode/toolUseId": id } }));
      save();
    }
  }
}`;

interface Run { calls: object[]; messages?: ModelMessage[]; tools?: ToolSet; system?: string; stopWhen?: () => boolean }

async function run(dir: string, { calls, ...options }: Run) {
  writeFileSync(join(dir, "claude.mjs"), PROGRAM);
  writeFileSync(join(dir, "script.json"), JSON.stringify({ calls }));
  const client = createClaudeClient({ program: () => join(dir, "claude.mjs") });
  const result = await runOnce({
    model: nativeModel(client, "example") as LanguageModel, messages: [{ role: "user", content: "hello" }], stopWhen: stepCountIs(5), ...options,
  });
  return { result, seen: JSON.parse(readFileSync(join(dir, "seen.json"), "utf8")) };
}

const act = (execute: () => Promise<unknown>, output?: object): ToolSet[string] => tool({
  inputSchema: jsonSchema({ type: "object" }), execute, ...(output ? { toModelOutput: () => output as never } : {}),
});
const settled = async (check: () => boolean): Promise<void> => {
  for (let n = 0; n < 100 && !check(); n += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(check(), true);
};
const running = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe("a turn with the installed Claude Code", () => {
  it("shows it only the harness prompt and tools, and hands each result to its own call", async () => withDir("kou-claude-test-", async (dir) => {
    const system = "rules ".repeat(10_000);
    const { result, seen } = await run(dir, {
      system,
      calls: [
        { text: "let me see", tools: [{ id: "toolu_1", name: "look", input: { q: "a" } }, { id: "toolu_2", name: "fail", input: {} }, { id: "toolu_3", name: "photo", input: {} }] },
        { text: "done" },
      ],
      tools: {
        look: act(async () => "found"),
        fail: act(async () => { throw new Error("broken"); }),
        photo: act(async () => 1, { type: "content", value: [{ type: "text", text: "a photo" }, { type: "file", mediaType: "image/png", data: { type: "data", data: IMAGE } }] }),
      },
    });
    assert.equal(result.text, "done");
    assert.deepEqual([result.usage.inputTokens, result.usage.outputTokens], [20, 18]);
    assert.equal(seen.system, system);
    assert.deepEqual(seen.tools, ["look", "fail", "photo"]);
    assert.equal(seen.args[seen.args.indexOf("--tools") + 1], "");
    assert.deepEqual(seen.stranger, [403, 403]);
    assert.deepEqual(seen.results[0], { content: [{ type: "text", text: "found" }] });
    assert.equal(seen.results[1].isError, true);
    assert.match(seen.results[1].content[0].text, /broken/);
    assert.deepEqual(seen.results[2].content.map((part: { type: string }) => part.type), ["text", "image"]);
  }));

  it("ends the program and removes what it left once a message closes the turn", async () => withDir("kou-claude-test-", async (dir) => {
    let delivered = false;
    const { seen } = await run(dir, {
      calls: [{ tools: [{ id: "toolu_1", name: "send_message", input: {} }] }, { text: "extra" }],
      tools: { send_message: act(async () => { delivered = true; return "sent"; }) },
      stopWhen: () => delivered,
    });
    assert.deepEqual(seen.results, []);
    await settled(() => !running(seen.pid) && !existsSync(seen.files));
  }));

  it("gives it the past of another provider in the shape it accepts", async () => withDir("kou-claude-test-", async (dir) => {
    const { seen } = await run(dir, {
      calls: [{ text: "ok" }],
      tools: { look: act(async () => "found") },
      messages: [
        { role: "assistant", content: "welcome" },
        { role: "user", content: "one" },
        { role: "assistant", content: [{ type: "reasoning", text: "private" }, { type: "tool-call", toolCallId: "call:1/a", toolName: "look", input: { q: "a" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call:1/a", toolName: "look", output: { type: "text", value: "found" } }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call:1/a", toolName: "look", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call:1/a", toolName: "look", output: { type: "error-text", value: "nothing" } }] },
        { role: "user", content: [{ type: "text", text: "two" }, { type: "file", mediaType: "image/png", data: IMAGE }, { type: "file", mediaType: "audio/wav", filename: "note.wav", data: "UklGRg==" }] },
      ],
    });
    const past = seen.past.map((line: { type: string; message: { content: Array<{ type: string; id?: string; tool_use_id?: string }> } }) => [line.type, ...line.message.content.map((block) => [block.type, block.id ?? block.tool_use_id].filter(Boolean).join(" "))]);
    assert.deepEqual(past, [
      ["user", "text"], ["assistant", "text"], ["user", "text"],
      ["assistant", "tool_use call_1_a"], ["user", "tool_result call_1_a"],
      ["assistant", "tool_use call_1_a_2"], ["user", "tool_result call_1_a_2"],
    ]);
    assert.doesNotMatch(JSON.stringify(seen.past), /private/);
    assert.deepEqual(seen.now.map((block: { type: string }) => block.type), ["text", "image", "text"]);
    assert.match(seen.now[2].text, /note\.wav/);
  }));

  it("never passes a key of this machine nor lets the client open files by itself", async () => withDir("kou-claude-test-", async (dir) => {
    const before = process.env["KOU_EXEC_ENV"];
    process.env["ANTHROPIC_API_KEY"] = "synthetic";
    process.env["KOU_EXEC_ENV"] = "ANTHROPIC_API_KEY";
    try {
      const { seen } = await run(dir, { calls: [{ text: "ok" }] });
      assert.equal(seen.env.includes("ANTHROPIC_API_KEY"), false);
      assert.ok(seen.env.includes("CLAUDE_CODE_DISABLE_ATTACHMENTS"), "a path written with @ is never read by the client itself");
      for (const name of ["ENVIRONMENT_INFO", "CURRENT_DATE"]) {
        assert.ok(seen.env.includes(`CLAUDE_CODE_DISABLE_${name}`), "a note of the client behind each message would spoil the cache of the earlier ones");
      }
      assert.equal(seen.tools, undefined);
    } finally {
      delete process.env["ANTHROPIC_API_KEY"];
      if (before === undefined) delete process.env["KOU_EXEC_ENV"]; else process.env["KOU_EXEC_ENV"] = before;
    }
  }));

  it("says why it could not answer without repeating what the service said", async () => withDir("kou-claude-test-", async (dir) => {
    const refused = (error: string, detail = "") => ({ type: "assistant", error, message: { content: [{ type: "text", text: `private detail ${detail}` }] } });
    const cases: Array<[object[], number, boolean]> = [
      [[{ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }, refused("rate_limit")], 402, false],
      [[refused("rate_limit", "You've hit your session limit")], 402, false],
      [[refused("rate_limit")], 503, true],
      [[refused("authentication_failed")], 401, false],
      [[{ type: "system", subtype: "model_fallback" }], 403, false],
    ];
    for (const [messages, statusCode, isRetryable] of cases) {
      await assert.rejects(run(dir, { calls: [{ messages }] }), (error: { statusCode?: number; isRetryable?: boolean; message: string }) => {
        assert.deepEqual([error.statusCode, error.isRetryable], [statusCode, isRetryable]);
        assert.doesNotMatch(error.message, /private detail/);
        return true;
      });
    }
  }));

  it("counts only a plan as signed in and says what is left of it", async () => withDir("kou-claude-test-", async (dir) => {
    writeFileSync(join(dir, "claude.mjs"), PROGRAM);
    const client = createClaudeClient({ program: () => join(dir, "claude.mjs") });
    for (const [account, signedIn] of [[{ loggedIn: true, authMethod: "claude.ai" }, true], [{ loggedIn: true, authMethod: "api_key" }, false], [{ loggedIn: false, authMethod: "none" }, false]] as const) {
      writeFileSync(join(dir, "script.json"), JSON.stringify({ account }));
      assert.deepEqual(await client.status(), { installed: true, signedIn, version: "9.8.7" });
    }
    const window = (utilization: number, resets_at: string | null) => ({ utilization, resets_at });
    writeFileSync(join(dir, "script.json"), JSON.stringify({ usage: { subscription_type: "pro", rate_limits: { five_hour: window(42, "2026-01-01T05:00:00Z"), seven_day: window(51, null), seven_day_opus: null, seven_day_sonnet: window(3, null) } } }));
    assert.deepEqual(await client.limits(), { plan: "pro", windows: [
      { minutes: 300, usedPercent: 42, resetsAt: "2026-01-01T05:00:00Z" }, { minutes: 10080, usedPercent: 51 }, { minutes: 10080, usedPercent: 3, name: "Sonnet" },
    ] });
    assert.deepEqual(await createClaudeClient({ program: () => undefined }).status(), { installed: false, signedIn: false });
  }));
});
