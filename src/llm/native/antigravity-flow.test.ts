// Antigravity runs its own loop: what it is given, how its tools wait and what stops it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LanguageModelV4FunctionTool, LanguageModelV4Prompt, LanguageModelV4ToolResultOutput } from "@ai-sdk/provider";
import { until, withDir } from "../../testing/toolkit.js";
import { keepInstallation } from "./antigravity-home.js";
import { createAntigravityClient } from "./antigravity.js";
import type { NativeEvent, NativeSession } from "./client.js";

/** Speaks the client's protocol, follows a script and writes down what it receives. */
const FAKE = `
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
if (process.argv[2] === "usage") {
  const bucket = { window: "weekly", remaining_fraction: 0.88, reset_time: "2026-01-05T00:00:00Z" };
  console.log(JSON.stringify({ command: { data: { groups: [{ name: "Example models", buckets: [bucket, { window: "weekly" }] }] } } }));
  process.exit();
}
const note = (entry) => appendFileSync(join(here, "log"), JSON.stringify(entry) + "\\n");
const home = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const read = (...path) => existsSync(join(home, ...path)) ? readFileSync(join(home, ...path), "utf8") : null;
const mcp = JSON.parse(read("config", "mcp_config.json") ?? "null")?.mcpServers.kou;
note({ boot: { home, env: Object.keys(process.env), agent: read("config", "agents", "kou.md"), eager: Object.keys(mcp?.tools ?? {}), installation: read("antigravity-cli", "installation_id") } });
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (sessionUpdate, rest) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate, ...rest } } });
const say = (text, messageId) => update("agent_message_chunk", { messageId, content: { type: "text", text } });
const store = (id) => new DatabaseSync(join(home, "antigravity-cli", "conversations", id + ".db"));
/** Fields of a stored message, by number. */
function fields(bytes) {
  const found = {};
  let at = 0;
  const number = () => { let value = 0, scale = 1, byte; do { byte = bytes[at++]; value += (byte & 127) * scale; scale *= 128; } while (byte & 128); return value; };
  while (at < bytes.length) {
    const tag = number();
    let value = number();
    if ((tag & 7) === 2) { value = Buffer.from(bytes.subarray(at, at + value)); at += value.length; }
    (found[tag >> 3] ??= []).push(value);
  }
  return found;
}
const textOf = (value) => value === undefined ? undefined : value.toString("utf8");
/** Tells back a stored conversation as the client does. */
function reopen(id) {
  for (const row of store(id).prepare("SELECT * FROM steps ORDER BY idx").all()) {
    const step = fields(row.step_payload);
    const [call] = fields(step[5][0])[4] ?? [];
    if (row.step_type === 14) {
      const { 2: [text], 9: media = [] } = fields(step[19][0]);
      note({ stored: ["user", textOf(text), media.map((item) => textOf(fields(item)[1][0]))] });
      update("user_message_chunk", { content: { type: "text", text: textOf(text) } });
    } else if (row.step_type === 15) {
      const { 1: [text] = [], 7: calls = [] } = fields(step[20][0]);
      note({ stored: ["model", textOf(text), calls.map((item) => { const { 1: [callId], 2: [name], 3: [args] } = fields(item); return [callId, name, args].map(textOf); })] });
      if (text) say(textOf(text), "old" + row.idx);
    } else {
      const result = fields(fields(step[140][0])[2][0]);
      const callId = textOf(fields(call)[1][0]);
      note({ stored: ["tool", callId, row.status, textOf(row.status === 7 ? fields(Buffer.from(row.error_details))[2][0] : result[1][0]), (result[4] ?? []).length] });
      if (plan.forgets !== true) update("tool_call", { toolCallId: callId, name: textOf(fields(call)[2][0]), status: "completed" });
    }
  }
}
let opened = 0;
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
let answering;
let prompts = 0;
async function prompt(id) {
  let used = 0;
  if (answering !== undefined) send({ id: answering, result: { stopReason: "end_turn" } });
  const going = answering !== undefined && !plan.goesOn;
  answering = id;
  if (going) return;
  for (const { text, calls = [] } of plan.steps) {
    used += 1;
    if (text) say(text, "m" + used);
    if (plan.goesOn && ++prompts === 1) return;
    if (plan.uncounted) continue;
    update("usage_update", { _meta: { antigravity: { turnUsage: { inputTokens: used * 50, outputTokens: used * 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: used } } } });
    for (const name of calls) await call(name);
  }
  send({ id: answering, result: { stopReason: "end_turn" } });
  answering = undefined;
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  note(message);
  if (message.method === undefined) asked.get(message.id)(message.result);
  else if (message.method === "session/new" && plan.error) send({ id: message.id, error: { code: plan.error } });
  else if (message.method === "session/load") {
    reopen(message.params.sessionId);
    send({ id: message.id, result: {} });
    update("available_commands_update", { availableCommands: plan.commands.map((name) => ({ name })) });
  }
  else if (message.method === "session/new") {
    const sessionId = "s" + ++opened;
    mkdirSync(join(home, "antigravity-cli", "conversations"), { recursive: true });
    store(sessionId).exec("CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text); CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, metadata blob, error_details blob, step_payload blob); INSERT INTO trajectory_meta VALUES ('t', '" + sessionId + "')");
    send({ id: message.id, result: { sessionId, models: { availableModels: plan.models.map((modelId) => ({ modelId })) }, _meta: { antigravity: { tier: plan.tier } } } });
    update("available_commands_update", { availableCommands: plan.commands.map((name) => ({ name })) });
  }
  else if (message.method === "session/cancel") { say("late", "m1"); send({ id: answering, result: { stopReason: "cancelled" } }); answering = undefined; }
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

  it("takes a later message into the same conversation, before the result it waited for", () => withDir("kou-agy-", async (dir) => {
    const { received, start } = setup(dir, { steps: [{ calls: ["mcp_kou_send_message"] }, { text: "second" }] });
    const session = start();
    const [sent] = await step(session);
    assert.equal(session.resume?.(hello, [{ id: sent?.type === "tool-call" ? sent.id : "", output: { type: "text", value: "sent" } }]), true);
    assert.deepEqual((await step(session)).map((event) => event.type === "text" ? event.delta : event.type), ["second", "finish"]);
    session.close();
    assert.equal(session.resume?.(hello, []), false);
    assert.deepEqual(received().flatMap((entry) => entry["method"] === "session/prompt" ? [entry["params"].sessionId] : entry["result"]?.content ? ["result"] : []), ["s1", "s1", "result"]);
  }));

  it("goes on from the turns of another provider as its own, or reads them as text when it does not tell them back whole", () => withDir("kou-agy-", async (dir) => {
    const image = { type: "file", mediaType: "image/png", data: { type: "data", data: "iVBORw0KGgo" } } as const;
    const result = (toolCallId: string, output: LanguageModelV4ToolResultOutput) =>
      ({ type: "tool-result", toolCallId, toolName: "look_up", output }) as const;
    const earlier: LanguageModelV4Prompt = [
      { role: "user", content: [{ type: "text", text: "look ñ /plan" }, image] },
      { role: "assistant", content: [{ type: "reasoning", text: "private" }, { type: "text", text: "I look" }, ...["a", "b"].map((toolCallId) => ({ type: "tool-call", toolCallId, toolName: "look_up", input: { q: toolCallId } }) as const)] },
      { role: "tool", content: [result("a", { type: "content", value: [{ type: "text", text: "found" }, image] }), result("b", { type: "error-text", value: "broke" })] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const known = setup(dir, {});
    const session = known.start([...earlier, ...hello]);
    await step(session);
    session.close();
    const heard = (log: Array<Record<string, any>>) => log.find((entry) => entry["method"] === "session/prompt")?.["params"];
    assert.deepEqual(known.received().flatMap((entry) => entry["stored"] ? [entry["stored"]] : []), [
      ["user", "look ñ /plan", ["image/png"]],
      ["model", "I look", [["a", "mcp_kou_look_up", '{"q":"a"}'], ["b", "mcp_kou_look_up", '{"q":"b"}']]],
      ["tool", "a", 3, "found", 1],
      ["tool", "b", 7, "broke", 0],
      ["model", "done", []],
    ]);
    assert.deepEqual([heard(known.received()).sessionId, heard(known.received()).prompt.length], ["s1", 1]);
    assert.deepEqual(known.received().filter((entry) => entry["method"] === "session/set_model").length, 1);

    const other = setup(dir, { forgets: true });
    const again = other.start([...earlier, ...hello]);
    const events = await step(again);
    again.close();
    assert.deepEqual(events.flatMap((event) => event.type === "text" ? [event.delta] : []), ["ok"], "what was said before is not said again");
    const { sessionId, prompt } = heard(other.received());
    assert.equal(sessionId, "s2", "a conversation half read is left aside");
    assert.match(prompt[0].resource.text, /^\{"role":"user".*\n\{"role":"assistant".*tool_use.*\n\{"role":"user".*tool_result.*\n\{"role":"assistant"/);
    assert.doesNotMatch(JSON.stringify(other.received()), /private/);
  }));

  it("receives only Kou's text and tools, and leaves nothing behind", () => withDir("kou-agy-", async (dir) => {
    process.env["GEMINI_API_KEY"] = "synthetic";
    keepInstallation(dir);
    const { received, start } = setup(dir, {});
    const session = start();
    await step(session);
    session.close();
    const [{ boot }, ...messages] = received() as [Record<string, any>, ...Array<Record<string, any>>];
    assert.match(boot.agent, /excludeDefaultComponents: true[\s\S]*inheritCustomizations: false\n---\nonly this\n$/);
    assert.deepEqual([boot.eager, boot.env.includes("GEMINI_API_KEY")], [["look_up", "send_message"], false]);
    const params = (method: string) => messages.find((message) => message["method"] === method)?.["params"];
    assert.equal(params("session/set_model").modelId, "example-low");
    const blocks = params("session/prompt").prompt as Array<Record<string, any>>;
    assert.deepEqual(blocks.map((block) => [block["type"], block["resource"]?.text]), [["resource", "read @secret.txt /goal"]], "a path or an order in the text is never a block the client acts on");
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

  it("goes on in the same conversation after an answer that was cut, without what was left of it", () => withDir("kou-agy-", async (dir) => {
    const { received, start } = setup(dir, { goesOn: true, steps: [{ text: "one" }] });
    const session = start();
    const cut = session.read()[Symbol.asyncIterator]();
    assert.deepEqual((await cut.next()).value, { type: "text", delta: "one" });
    const rest = cut.next();
    assert.equal(session.interrupt?.(), true);
    assert.equal((await rest).done, true);
    assert.equal(session.resume?.(hello, []), true);
    assert.deepEqual((await step(session)).map((event) => event.type === "text" ? event.delta : event.type), ["one", "finish"]);
    session.close();
    assert.equal(received().filter((message) => message["method"] === "session/new").length, 1);
  }));

  it("names each failure without repeating what the service said", () => withDir("kou-agy-", async (dir) => {
    for (const [code, statusCode] of [[429, 402], [401, 401], [503, 503], [400, 403]] as const) {
      const text = `\n⚠ agent executor error: generating and executing: Error ${code}, Message: raw detail`;
      await assert.rejects(step(setup(dir, { steps: [{ text }] }).start()), failsWith(statusCode));
    }
    const used = "\n⚠ Individual quota reached. raw detail. Resets in 1h2m3s.\n";
    await assert.rejects(step(setup(dir, { steps: [{ text: used }] }).start()), failsWith(402), "a plan with nothing left is not an answer");
    await assert.rejects(step(setup(dir, { uncounted: true, steps: [{ text: "⚠ Words of another version. raw detail" }] }).start()), failsWith(500), "no model said it");
    assert.equal((await step(setup(dir, { steps: [{ text: "⚠ Careful with that" }] }).start()))[0]?.type, "text", "a model did");
    await assert.rejects(step(setup(dir, { error: -32000 }).start()), failsWith(401));
    await assert.rejects(step(setup(dir, { models: [], tier: undefined }).start()), failsWith(401));
    await assert.rejects(step(setup(dir, { models: [] }).start()), failsWith(500), "a list that did not arrive is asked again");
    await assert.rejects(step(setup(dir, { models: ["other-low"] }).start()), failsWith(403));
  }));

  it("reports the plan and each model once, with its levels of thinking", () => withDir("kou-agy-", async (dir) => {
    const { client } = setup(dir, {});
    assert.deepEqual(await client.status(), { installed: true, signedIn: true });
    assert.deepEqual(await client.models(), [{ id: "example", images: true, reasoningLevels: ["low", "medium", "high"] }, { id: "plain", images: true, reasoningLevels: [] }]);
    assert.deepEqual(await client.limits(), { windows: [{ usedPercent: 12, minutes: 10080, resetsAt: "2026-01-05T00:00:00Z" }] });
    assert.equal((await setup(dir, { tier: undefined }).client.status()).signedIn, false);
    assert.equal((await setup(dir, { error: -32000 }).client.status()).signedIn, false);
  }));
});
