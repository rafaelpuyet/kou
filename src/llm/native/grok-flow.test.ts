// Grok runs its own loop: what it is given, how its tools wait and what stops it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LanguageModelV4FunctionTool, LanguageModelV4Prompt } from "@ai-sdk/provider";
import { until, withDir } from "../../testing/toolkit.js";
import { withProviderSessionKey } from "../../tools/run-scope.js";
import type { NativeEvent, NativeSession } from "./client.js";
import { createGrokClient } from "./grok.js";

/** Speaks the client's protocol, follows a script and writes down what it receives. */
const FAKE = `
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
const note = (entry) => appendFileSync(join(here, "log"), JSON.stringify(entry) + "\\n");
note({ boot: { env: process.env, config: readFileSync(join(process.env.GROK_HOME, "config.toml"), "utf8") } });
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (sessionUpdate, rest) => send({ method: /_chunk$|^tool_call$/.test(sessionUpdate) && sessionUpdate !== "tool_call_delta_chunk" ? "session/update" : "_x.ai/session_notification", params: { update: { sessionUpdate, ...rest } } });
const models = { currentModelId: plan.current, availableModels: [{ modelId: "example", _meta: { totalContextTokens: 500000, reasoningEfforts: [{ id: "high" }, { id: "low" }] } }] };
const asked = new Map();
let server;
async function call({ id, tool = "use_tool", name, input }) {
  const toolCall = { toolCallId: id, title: name, rawInput: { tool_name: name, tool_input: input }, _meta: { "x.ai/tool": { name: tool } } };
  if (plan.silent !== true) update("tool_call", toolCall);
  const { outcome } = await new Promise((resolve) => { asked.set(id, resolve); send({ id, method: "session/request_permission", params: { toolCall, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "no", kind: "reject_once" }] } }); });
  note({ permission: [name, outcome.optionId] });
  if (outcome.optionId !== "yes") return;
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const answer = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: name.slice(5), arguments: input } }) });
  note({ result: [id, JSON.parse((await answer.text()).split("data: ")[1]).result.content[0].text] });
}
async function prompt(id) {
  if (plan.retry) { update("retry_state", { type: "retrying", reason: plan.retry }); return; }
  if (plan.failure) { send({ id, error: plan.failure }); return; }
  for (const { text, calls = [] } of plan.steps) {
    if (text) update("agent_message_chunk", { content: { type: "text", text } });
    if (plan.unannounced !== true) calls.forEach(({ id, tool = "use_tool", name, input }, tool_index) => {
      const written = JSON.stringify({ tool_name: name, tool_input: input });
      update("tool_call_delta_chunk", { tool_index, tool_call_id: id, name: tool });
      update("tool_call_delta_chunk", { tool_index, arguments_delta: written.slice(0, 9) });
      update("tool_call_delta_chunk", { tool_index, arguments_delta: written.slice(9) });
    });
    update("response_completed", { usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 40, reasoning_tokens: 1 } });
    // Started together, in the opposite order.
    await Promise.all([...calls].reverse().map(call));
  }
  send({ id, result: { stopReason: "end_turn" } });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  note(message);
  const { id, method, params } = message;
  if (method === undefined) asked.get(id)(message.result);
  else if (method === "initialize") send({ id, result: { authMethods: plan.methods.map((id) => ({ id })) } });
  else if (method === "_x.ai/billing") send({ id, result: { config: { creditUsagePercent: 80, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-01-05T00:00:00Z" } }, subscription_tier: "Example" } });
  else if (method === "session/new") send({ id, result: { sessionId: "new", models } });
  else if (method === "session/load") {
    server = params.mcpServers[0];
    const [folder] = readdirSync(join(process.env.GROK_HOME, "sessions"));
    const path = join(process.env.GROK_HOME, "sessions", folder, params.sessionId);
    note({ path, folder: decodeURIComponent(folder), history: readFileSync(join(path, "chat_history.jsonl"), "utf8").trim().split("\\n").map((line) => JSON.parse(line)), summary: JSON.parse(readFileSync(join(path, "summary.json"), "utf8")) });
    send({ id, result: { models, configOptions: plan.options.map((id) => ({ id })) } });
  }
  else if (method === "session/prompt") void prompt(id);
  else send({ id, result: {} });
});
`;

const tools: LanguageModelV4FunctionTool[] = ["look_up", "send_message"].map((name) => ({ type: "function", name, description: `${name} does`, inputSchema: { type: "object" } }));
const hello: LanguageModelV4Prompt = [{ role: "user", content: [{ type: "text", text: "/compact @secret.txt" }] }];
const look = (id: string, q: string) => ({ id, name: "kou__look_up", input: { q } });

function setup(dir: string, plan: Record<string, unknown>) {
  const program = join(dir, "client.mjs");
  writeFileSync(program, FAKE);
  writeFileSync(join(dir, "log"), "");
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ methods: ["cached_token", "grok.com"], current: "example", options: ["model", "reasoning_effort"], steps: [{ text: "ok" }], ...plan }));
  const client = createGrokClient({ program });
  const received = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
  return { client, received, start: (messages = hello) => client.start({ model: "example", system: "only this", messages, tools, reasoning: "low" }) };
}

async function step(session: NativeSession): Promise<NativeEvent[]> {
  const events: NativeEvent[] = [];
  for await (const event of session.read()) events.push(event);
  return events;
}

const callsIn = (events: NativeEvent[]) => events.flatMap((event) => event.type === "tool-call" ? [event] : []);
const failsWith = (statusCode: number) => (error: Error & { statusCode?: number }) => error.statusCode === statusCode && !error.message.includes("raw detail");

describe("Grok", () => {
  it("asks for several of Kou's tools at once and gives each its own result", () => withDir("kou-grok-", async (dir) => {
    const steps = [{ text: "let me see", calls: [look("a", "1"), look("b", "2")] }, { calls: [look("c", "1")] }, { text: "done" }];
    for (const unannounced of [false, true]) {
      const { received, start } = setup(dir, { steps, unannounced });
      const session = start();
      const first = await step(session);
      assert.deepEqual(callsIn(first).map(({ name, input }) => [name, input]).sort(), [["look_up", '{"q":"1"}'], ["look_up", '{"q":"2"}']]);
      const end = first.at(-1);
      assert.deepEqual(end?.type === "finish" && [end.reason, end.usage?.inputTokens.total, end.usage?.inputTokens.cacheRead, end.usage?.outputTokens.reasoning], ["tool-calls", 90, 40, 1]);
      session.answer(callsIn(first).map(({ id, input }) => ({ id, output: { type: "text", value: `for ${input}` } })));
      const second = callsIn(await step(session));
      session.answer(second.map(({ id }) => ({ id, output: { type: "text", value: "again" } })));
      const last = await step(session);
      assert.deepEqual([last[0], last.at(-1)?.type === "finish" && last.length], [{ type: "text", delta: "done" }, 2]);
      session.close();
      const results = Object.fromEntries(received().flatMap((entry) => entry["result"] instanceof Array ? [entry["result"]] : []));
      assert.deepEqual(results, { a: 'for {"q":"1"}', b: 'for {"q":"2"}', c: "again" }, "an earlier result is never given to a later call");
    }
  }));

  it("goes on from earlier turns as its own, with nothing of the person's but their sign-in", () => withDir("kou-grok-", async (dir) => {
    Object.assign(process.env, { XAI_API_KEY: "synthetic", GROK_HOME: join(dir, "personal") });
    const image = { type: "file", mediaType: "image/png", data: { type: "data", data: "iVBORw0KGgo" } } as const;
    const { received, start } = setup(dir, {});
    const session = start([
      { role: "user", content: [{ type: "text", text: "look ñ" }, image] },
      { role: "assistant", content: [{ type: "reasoning", text: "private" }, { type: "text", text: "I look" }, { type: "tool-call", toolCallId: "a", toolName: "look_up", input: { q: "a" } }, { type: "tool-call", toolCallId: "b", toolName: "look_up", input: { q: "b" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "look_up", output: { type: "content", value: [{ type: "text", text: "found" }, image] } }, { type: "tool-result", toolCallId: "b", toolName: "look_up", output: { type: "error-text", value: "broke" } }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      ...hello,
    ]);
    await step(session);
    const log = received();
    const loaded = log.find((entry) => entry["history"]) as Record<string, any>;
    const [system, ...turns] = loaded["history"];
    assert.match(system.content, /^only this\n[\s\S]*"tool_name":"kou__look_up","description":"look_up does","tool_input":\{"type":"object"\}/);
    const shown = { type: "image", url: "data:image/png;base64,iVBORw0KGgo" };
    const call = (id: string) => ({ id, name: "use_tool", arguments: JSON.stringify({ tool_name: "kou__look_up", tool_input: { q: id } }) });
    assert.deepEqual(turns, [
      { type: "user", content: [{ type: "text", text: "look ñ" }, shown], prompt_index: 0 },
      { type: "assistant", content: "I look", tool_calls: [call("a"), call("b")] },
      { type: "tool_result", tool_call_id: "a", content: "found" },
      { type: "tool_result", tool_call_id: "b", content: "Error: broke" },
      { type: "user", content: [{ type: "text", text: "[Image extracted from tool result above]" }, shown] },
      { type: "assistant", content: "done" },
      { type: "user", content: [{ type: "text", text: "/compact @secret.txt" }], prompt_index: 1 },
    ]);
    const params = (method: string) => log.find((entry) => entry["method"] === method)?.["params"];
    assert.doesNotMatch(JSON.stringify(params("session/prompt").prompt), /secret/, "the client would open a path of the message and obey its orders");
    assert.deepEqual([loaded["summary"].current_model_id, loaded["summary"].generated_title !== "", params("session/set_config_option").value], ["example", true, "low"]);
    assert.deepEqual([params("authenticate").methodId, params("session/load")._meta.agentProfile.tools], ["cached_token", ["use_tool"]]);
    const { env, config } = log[0]?.["boot"];
    assert.deepEqual([env.XAI_API_KEY, env.GROK_AUTH_PATH], [undefined, join(dir, "personal", "auth.json")]);
    assert.notEqual(env.GROK_HOME, join(dir, "personal"));
    assert.match(config, /auto_update = false/);
    session.close();
    await until(() => !existsSync(loaded["path"]));
    delete process.env["XAI_API_KEY"];
    delete process.env["GROK_HOME"];
  }));

  it("keeps the id of a conversation from one message to the next, and never shares it", () => withDir("kou-grok-", async (dir) => {
    const { received, start } = setup(dir, {});
    const opened = () => received().flatMap((entry) => entry["path"] === undefined ? [] : [entry["path"] as string]);
    const ask = (key: string) => withProviderSessionKey(key, () => start());
    const first = ask("chat:example");
    await step(first);
    const meanwhile = ask("chat:example");
    await step(meanwhile);
    for (const session of [first, meanwhile]) session.close();
    await until(() => opened().every((path) => !existsSync(path)));
    for (const key of ["chat:example", "worker:example"]) {
      const session = ask(key);
      await step(session);
      session.close();
    }
    const [one, two, three, four] = opened();
    assert.equal(three, one);
    assert.equal(new Set([one, two, four]).size, 3);
  }));

  it("refuses the client's own tools, and stops if it would run one", () => withDir("kou-grok-", async (dir) => {
    const steps = [{ calls: [{ id: "x", tool: "run_terminal_command", name: "kou__look_up", input: {} }] }, { text: "went on" }];
    const quiet = setup(dir, { silent: true, steps });
    const session = quiet.start();
    assert.equal(callsIn(await step(session)).length, 0);
    session.close();
    assert.deepEqual(quiet.received().find((entry) => entry["permission"])?.["permission"], ["kou__look_up", "no"]);
    await assert.rejects(step(setup(dir, { steps }).start()), failsWith(424));
  }));

  it("names each failure without repeating what the service said", () => withDir("kou-grok-", async (dir) => {
    for (const [http_status, statusCode] of [[402, 402], [401, 401], [403, 403], [500, 503]] as const) {
      await assert.rejects(step(setup(dir, { failure: { code: -32603, message: "raw detail", data: { message: "raw detail", http_status } } }).start()), failsWith(statusCode));
    }
    await assert.rejects(step(setup(dir, { failure: { code: -32003, data: "raw detail" } }).start()), failsWith(402));
    await assert.rejects(step(setup(dir, { retry: "API error (status 503 Service Unavailable): raw detail" }).start()), failsWith(503), "Kou decides when to try again");
    await assert.rejects(step(setup(dir, { retry: "API error (status 429 Too Many Requests): raw detail" }).start()), failsWith(402));
    await assert.rejects(step(setup(dir, { current: "other" }).start()), failsWith(403));
    const signedOut = setup(dir, { methods: ["xai.api_key", "grok.com"] });
    await assert.rejects(step(signedOut.start()), failsWith(401), "a key never pays instead of the plan");
    assert.equal(signedOut.received().some((entry) => entry["method"] === "session/load"), false);
  }));

  it("reports the plan and its models with their levels of thinking", () => withDir("kou-grok-", async (dir) => {
    const { client } = setup(dir, {});
    assert.deepEqual(await client.status(), { installed: true, signedIn: true });
    assert.deepEqual(await client.models(), [{ id: "example", images: true, reasoningLevels: ["low", "high"], context: 500000 }]);
    assert.deepEqual(await client.limits(), { plan: "Example", windows: [{ usedPercent: 80, minutes: 10080, resetsAt: "2026-01-05T00:00:00Z" }] });
    assert.deepEqual(await setup(dir, { methods: ["grok.com"] }).client.status(), { installed: true, signedIn: false });
  }));
});
