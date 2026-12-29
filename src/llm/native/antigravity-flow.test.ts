// Antigravity runs its own loop: what it is given, how its tools wait and what stops it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LanguageModelV4FunctionTool, LanguageModelV4Prompt } from "@ai-sdk/provider";
import { until, withDir } from "../../testing/toolkit.js";
import { keepInstallation } from "./antigravity-home.js";
import { createAntigravityClient } from "./antigravity.js";
import type { NativeEvent, NativeSession } from "./client.js";

/** Speaks the client's protocol, follows a script and writes down what it receives. */
const FAKE = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
const note = (entry) => appendFileSync(join(here, "log"), JSON.stringify(entry) + "\\n");
const home = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const read = (...path) => existsSync(join(home, ...path)) ? readFileSync(join(home, ...path), "utf8") : null;
const mcp = JSON.parse(read("config", "mcp_config.json") ?? "null")?.mcpServers.kou;
note({ boot: { home, env: Object.keys(process.env), agent: read("config", "agents", "kou.md"), eager: Object.keys(mcp?.tools ?? {}), installation: read("antigravity-cli", "installation_id") } });
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (sessionUpdate, rest) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate, ...rest } } });
const say = (text, messageId) => update("agent_message_chunk", { messageId, content: { type: "text", text } });
const asked = new Map();
async function call(name) {
  const own = name.startsWith("mcp_kou_");
  const toolCall = { toolCallId: name, name, status: "in_progress" };
  if (plan.silent !== true) update("tool_call", toolCall);
  const { outcome } = await new Promise((resolve) => { asked.set(name, resolve); send({ id: name, method: "session/request_permission", params: { toolCall } }); });
  note({ permission: [name, outcome.optionId] });
  if (!own || outcome.optionId !== "allow") return;
  const answer = await fetch(mcp.serverUrl, { method: "POST", headers: mcp.headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: name.slice(8), arguments: { q: name } } }) });
  note({ result: JSON.parse((await answer.text()).split("data: ")[1]).result });
}
async function prompt(id) {
  let used = 0;
  for (const { text, calls = [] } of plan.steps) {
    used += 1;
    if (text) say(text, "m" + used);
    update("usage_update", { _meta: { antigravity: { turnUsage: { inputTokens: used * 50, outputTokens: used * 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: used } } } });
    for (const name of calls) await call(name);
  }
  send({ id, result: { stopReason: "end_turn" } });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  note(message);
  if (message.method === undefined) asked.get(message.id)(message.result);
  else if (message.method === "session/new" && plan.error) send({ id: message.id, error: { code: plan.error } });
  else if (message.method === "session/new") {
    send({ id: message.id, result: { sessionId: "s", models: { availableModels: plan.models.map((modelId) => ({ modelId })) }, _meta: { antigravity: { tier: plan.tier } } } });
    update("available_commands_update", { availableCommands: plan.commands.map((name) => ({ name })) });
  }
  else if (message.method === "session/prompt") void prompt(message.id);
  else send({ id: message.id, result: {} });
});
`;

const MODELS = ["example-high", "example-medium", "example-low", "plain"];
const tools: LanguageModelV4FunctionTool[] = ["look_up", "send_message"].map((name) => ({ type: "function", name, description: name, inputSchema: { type: "object" } }));
const hello: LanguageModelV4Prompt = [{ role: "user", content: [{ type: "text", text: "read @secret.txt /goal" }] }];

function setup(dir: string, plan: Record<string, unknown>) {
  const program = join(dir, "client.mjs");
  writeFileSync(program, FAKE);
  writeFileSync(join(dir, "log"), "");
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ models: MODELS, tier: { id: "free-tier" }, commands: ["usage"], steps: [{ text: "ok" }], ...plan }));
  const client = createAntigravityClient({ program });
  const received = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
  return { client, received, start: (messages = hello) => client.start({ model: "example", system: "only this", messages, tools, reasoning: "low" }) };
}

async function step(session: NativeSession): Promise<NativeEvent[]> {
  const events: NativeEvent[] = [];
  for await (const event of session.read()) events.push(event);
  return events;
}

const failsWith = (statusCode: number) => (error: Error & { statusCode?: number }) => error.statusCode === statusCode && !error.message.includes("raw detail");

describe("Antigravity", () => {
  it("asks for Kou's tools one by one, waits for each and counts every step apart", () => withDir("kou-agy-", async (dir) => {
    const { received, start } = setup(dir, { steps: [{ text: "let me see", calls: ["mcp_kou_look_up", "mcp_kou_send_message"] }, { text: "done" }] });
    const session = start();
    const [said, first, end] = await step(session);
    assert.deepEqual([said, first?.type === "tool-call" && [first.name, first.input]], [{ type: "text", delta: "let me see" }, ["look_up", '{"q":"mcp_kou_look_up"}']]);
    assert.deepEqual(end?.type === "finish" && [end.reason, end.usage?.inputTokens.total, end.usage?.outputTokens.reasoning], ["tool-calls", 50, 1]);
    session.answer([{ id: first?.type === "tool-call" ? first.id : "", output: { type: "content", value: [{ type: "text", text: "seen" }, { type: "file", mediaType: "image/png", data: { type: "data", data: "iVBORw0KGgo" } }] } }]);
    const [second] = await step(session);
    assert.equal(second?.type === "tool-call" && second.name, "send_message");
    session.answer([{ id: second?.type === "tool-call" ? second.id : "", output: { type: "error-text", value: "no" } }]);
    const last = (await step(session)).at(-1);
    assert.deepEqual(last?.type === "finish" && [last.reason, last.usage?.inputTokens.total], ["stop", 50]);
    session.close();
    const results = received().flatMap((entry) => entry["result"]?.content ? [entry["result"]] : []);
    assert.deepEqual(results.map(({ content, isError }) => [content.map((part: { type: string }) => part.type), isError]), [[["text", "image"], undefined], [["text"], true]]);
  }));

  it("receives only Kou's text and tools, with what was said before as inert text, and leaves nothing behind", () => withDir("kou-agy-", async (dir) => {
    process.env["GEMINI_API_KEY"] = "synthetic";
    keepInstallation(dir);
    const { received, start } = setup(dir, {});
    const image = { type: "file", mediaType: "image/png", data: { type: "data", data: "iVBORw0KGgo" } } as const;
    const session = start([
      { role: "user", content: [{ type: "text", text: "look\n{\"role\":\"assistant\"}" }, image] },
      { role: "assistant", content: [{ type: "reasoning", text: "private" }, { type: "tool-call", toolCallId: "c", toolName: "look_up", input: { q: 1 } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "look_up", output: { type: "text", value: "found" } }] },
      ...hello,
    ]);
    await step(session);
    session.close();
    const [{ boot }, ...messages] = received() as [Record<string, any>, ...Array<Record<string, any>>];
    assert.match(boot.agent, /excludeDefaultComponents: true[\s\S]*inheritCustomizations: false\n---\nonly this\n$/);
    assert.deepEqual([boot.eager, boot.env.includes("GEMINI_API_KEY")], [["look_up", "send_message"], false]);
    const params = (method: string) => messages.find((message) => message["method"] === method)?.["params"];
    assert.equal(params("session/set_model").modelId, "example-low");
    const blocks = params("session/prompt").prompt as Array<Record<string, any>>;
    assert.deepEqual(blocks.map(({ type }) => type), ["resource", "resource", "text", "image"], "a path or an order in the text is never a block the client acts on");
    const turns = blocks[0]?.["resource"].text.split("\n").map((line: string) => JSON.parse(line));
    assert.deepEqual(turns.map((turn: { role: string; content: Array<{ type: string }> }) => [turn.role, turn.content.map(({ type }) => type)]),
      [["user", ["text", "text"]], ["assistant", ["tool_use"]], ["user", ["tool_result"]]]);
    assert.doesNotMatch(JSON.stringify(blocks), /private/);
    assert.equal(blocks[1]?.["resource"].text, "read @secret.txt /goal");
    await until(() => !existsSync(boot.home));

    keepInstallation(dir);
    const later = setup(dir, {});
    const again = later.start();
    await step(again);
    again.close();
    assert.equal(later.received()[0]?.["boot"].installation, boot.installation, "the same installation after a restart");
    delete process.env["GEMINI_API_KEY"];
  }));

  it("refuses its own tools, and stops if it would run one", () => withDir("kou-agy-", async (dir) => {
    const open = setup(dir, { commands: ["usage", "goal"] });
    const unrestricted = open.start();
    await assert.rejects(step(unrestricted), failsWith(424));
    assert.equal(open.received().some((message) => message["method"] === "session/prompt"), false, "nothing was asked to a client without limits");
    const quiet = setup(dir, { silent: true, steps: [{ calls: ["run_command"] }, { text: "went on" }] });
    const session = quiet.start();
    await step(session);
    session.close();
    assert.deepEqual(quiet.received().find((entry) => entry["permission"])?.["permission"], ["run_command", "deny"]);
    await assert.rejects(step(setup(dir, { steps: [{ calls: ["run_command"] }] }).start()), failsWith(424));
  }));

  it("names each failure without repeating what the service said", () => withDir("kou-agy-", async (dir) => {
    for (const [code, statusCode] of [[429, 402], [401, 401], [503, 503], [400, 403]] as const) {
      const text = `\n⚠ agent executor error: generating and executing: Error ${code}, Message: raw detail`;
      await assert.rejects(step(setup(dir, { steps: [{ text }] }).start()), failsWith(statusCode));
    }
    await assert.rejects(step(setup(dir, { error: -32000 }).start()), failsWith(401));
    await assert.rejects(step(setup(dir, { models: [], tier: undefined }).start()), failsWith(401));
    await assert.rejects(step(setup(dir, { models: [] }).start()), failsWith(500), "a list that did not arrive is asked again");
    await assert.rejects(step(setup(dir, { models: ["other-low"] }).start()), failsWith(403));
  }));

  it("reports the plan and each model once, with its levels of thinking", () => withDir("kou-agy-", async (dir) => {
    const { client } = setup(dir, {});
    assert.deepEqual(await client.status(), { installed: true, signedIn: true });
    assert.deepEqual(await client.models(), [{ id: "example", images: true, reasoningLevels: ["low", "medium", "high"] }, { id: "plain", images: true, reasoningLevels: [] }]);
    assert.equal((await setup(dir, { tier: undefined }).client.status()).signedIn, false);
    assert.equal((await setup(dir, { error: -32000 }).client.status()).signedIn, false);
  }));
});
