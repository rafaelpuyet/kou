// ChatGPT's client runs as a separate program: what it is told, how its tools wait and how its failures read.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LanguageModelV4FunctionTool, LanguageModelV4Prompt } from "@ai-sdk/provider";
import { withDir } from "../../testing/tmp.js";
import { createChatgptClient } from "./chatgpt.js";
import type { NativeEvent, NativeSession } from "./client.js";

/** Speaks the client's protocol, follows a script per model call and writes down what it receives. */
const FAKE = `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const here = process.env.CODEX_HOME;
const plan = JSON.parse(readFileSync(here + "/plan.json", "utf8"));
appendFileSync(here + "/log", JSON.stringify({ cwd: process.cwd(), env: Object.keys(process.env) }) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const note = (method, params, turnId = "now") => send({ method, params: { ...params, turnId } });
const open = new Set();
let step = 0;
function model() {
  const { events = [], asks = [], error, goesOn } = plan.steps[step++];
  for (const [method, params] of events) note(method, params);
  if (error) return note("turn/completed", { turn: { status: "failed", error } });
  if (goesOn) return;
  for (const ask of asks) { open.add(ask.id); send(ask); }
  if (asks.length === 0) note("turn/completed", { turn: { status: "completed", error: null } });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  appendFileSync(here + "/log", line + "\\n");
  if (message.method === "initialize") send({ id: message.id, result: { userAgent: "kou/" + plan.version + " (test)" } });
  else if (message.method === "account/read") send({ id: message.id, result: { account: plan.account } });
  else if (message.method === "account/rateLimits/read") send({ id: message.id, result: plan.limits });
  else if (message.method === "model/list") send({ id: message.id, result: { data: plan.models, nextCursor: null } });
  else if (message.method === "thread/start") send({ id: message.id, result: { thread: { id: "t" } } });
  else if (message.method === "thread/inject_items") {
    send({ id: message.id, result: {} });
    for (const item of message.params.items) note("rawResponseItem/completed", { item }, "before");
  }
  else if (message.method === "turn/start") { send({ id: message.id, result: {} }); note("turn/started", { turn: { id: "now" } }); model(); }
  else if (message.method === "turn/interrupt") {
    note("item/agentMessage/delta", { itemId: "late", delta: "late" });
    note("turn/completed", { turn: { status: "interrupted", error: null } });
    send({ id: message.id, result: {} });
  }
  else if (message.method === undefined) { open.delete(message.id); if (open.size === 0) model(); }
  else if (message.id !== undefined) send({ id: message.id, result: {} });
});
`;

const usage = { inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5 };
const say = (delta: string, itemId = "m") => ["item/agentMessage/delta", { itemId, delta }];
const call = (id: string, name: string) => ["rawResponseItem/completed", { item: { type: "function_call", call_id: id, name, arguments: `{"q":"${id}"}` } }];
const asks = (id: number, callId: string) => ({ id, method: "item/tool/call", params: { callId } });
const end = ["rawResponse/completed", { usage }];
const tools: LanguageModelV4FunctionTool[] = ["look_up", "send_message"].map((name) => ({ type: "function", name, description: name, inputSchema: { type: "object" } }));
const hello: LanguageModelV4Prompt = [{ role: "user", content: [{ type: "text", text: "hello" }] }];

function setup(dir: string, plan: Record<string, unknown>) {
  const program = join(dir, "client.mjs");
  writeFileSync(program, FAKE);
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ version: "0.179.0", steps: [], ...plan }));
  const client = createChatgptClient({ program, home: dir });
  const received = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
  return { client, received, start: (messages = hello) => client.start({ model: "example-model", system: "only this", messages, tools, reasoning: "high" }) };
}

async function step(session: NativeSession): Promise<NativeEvent[]> {
  const events: NativeEvent[] = [];
  for await (const event of session.read()) events.push(event);
  return events;
}

async function until(done: () => boolean): Promise<void> {
  for (let left = 200; left > 0 && !done(); left -= 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(done());
}

describe("ChatGPT's client", () => {
  it("groups the calls of one step, keeps them waiting and refuses anything of its own", () => withDir("kou-chatgpt-", async (dir) => {
    const { received, start } = setup(dir, { steps: [
      { events: [say("let me see"), call("a", "look_up"), call("x", "shell"), call("b", "send_message"), end],
        asks: [asks(71, "a"), { id: 72, method: "item/commandExecution/requestApproval", params: {} }, asks(73, "b")] },
      { events: [say("one", "m1"), say("two", "m2"), end] },
    ] });
    const session = start();
    const first = await step(session);
    assert.deepEqual(first.map((event) => event.type === "tool-call" ? event.id : event.type), ["text", "a", "b", "finish"]);
    const finish = first.at(-1);
    assert.equal(finish?.type === "finish" && finish.reason, "tool-calls");
    assert.deepEqual(finish?.type === "finish" && [finish.usage?.inputTokens.noCache, finish.usage?.outputTokens.text], [60, 15]);
    session.answer([
      { id: "b", output: { type: "error-text", value: "no" } },
      { id: "a", output: { type: "content", value: [{ type: "text", text: "seen" }, { type: "file", mediaType: "image/png", data: { type: "data", data: "AAAA" } }] } },
    ]);
    const second = await step(session);
    assert.equal(second.flatMap((event) => event.type === "text" ? [event.delta] : []).join(""), "one\n\ntwo");
    session.close();
    const replies = received().filter((message) => message["id"] >= 71);
    assert.deepEqual(replies.find((reply) => reply["id"] === 71)?.["result"], { success: true, contentItems: [{ type: "inputText", text: "seen" }, { type: "inputImage", imageUrl: "data:image/png;base64,AAAA" }] });
    assert.equal(replies.find((reply) => reply["id"] === 73)?.["result"].success, false);
    assert.ok(replies.find((reply) => reply["id"] === 72)?.["error"]);
  }));

  it("goes on in the same thread after an answer that was cut, without what was left of it", () => withDir("kou-chatgpt-", async (dir) => {
    const { received, start } = setup(dir, { steps: [{ events: [say("one")], goesOn: true }, { events: [say("two", "m2"), end] }] });
    const session = start();
    const cut = session.read()[Symbol.asyncIterator]();
    assert.deepEqual((await cut.next()).value, { type: "text", delta: "one" });
    const rest = cut.next();
    assert.equal(session.interrupt?.(), true);
    assert.equal((await rest).done, true);
    assert.equal(session.resume?.(hello, []), true);
    assert.deepEqual((await step(session)).map((event) => event.type === "text" ? event.delta : event.type), ["two", "finish"]);
    session.close();
    assert.equal(received().filter((message) => message["method"] === "thread/start").length, 1);
  }));

  it("takes a later message into the same thread, right after the result it waited for", () => withDir("kou-chatgpt-", async (dir) => {
    const { received, start } = setup(dir, { steps: [
      { events: [call("a", "send_message"), end], asks: [asks(71, "a")] },
      { events: [say("second", "m1"), end] },
      { events: [say("third", "m2"), end] },
    ] });
    const session = start();
    await step(session);
    assert.equal(session.resume?.(hello, [{ id: "a", output: { type: "text", value: "sent" } }]), true);
    assert.deepEqual((await step(session)).map((event) => event.type), ["text", "finish"]);
    assert.equal(session.resume?.(hello, []), true);
    assert.deepEqual((await step(session)).map((event) => event.type), ["text", "finish"]);
    session.close();
    assert.equal(session.resume?.(hello, []), false);
    assert.deepEqual(received().flatMap((message) => /^(thread|turn)\//.test(message["method"]) ? [message["method"]] : message["id"] === 71 ? ["result"] : []),
      ["thread/start", "turn/start", "turn/steer", "result", "turn/start"]);
  }));

  it("receives only the harness's text and tools, and a history where every call has its result", () => withDir("kou-chatgpt-", async (dir) => {
    process.env["OPENAI_API_KEY"] = "synthetic";
    const { received, start } = setup(dir, { steps: [{ events: [say("ok"), end] }] });
    const output = { type: "text", value: "done" } as const;
    const session = start([
      ...hello,
      { role: "assistant", content: [{ type: "reasoning", text: "private" }, { type: "tool-call", toolCallId: "lost", toolName: "look_up", input: {} }] },
      { role: "user", content: [{ type: "text", text: "and this" }, { type: "file", mediaType: "audio/wav", filename: "a.wav", data: { type: "data", data: "AAAA" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "orphan", toolName: "look_up", output }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "look_up", input: { q: 1 } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "look_up", output }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "look_up", input: { q: 2 } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "look_up", output }] },
    ]);
    const events = await step(session);
    assert.equal(events.some((event) => event.type === "tool-call"), false, "the calls of the history never run again");
    session.close();
    delete process.env["OPENAI_API_KEY"];
    const [boot, ...messages] = received();
    assert.equal(boot?.["env"].includes("OPENAI_API_KEY"), false);
    await until(() => !existsSync(boot?.["cwd"]));
    const params = (method: string) => messages.find((message) => message["method"] === method)?.["params"];
    const { baseInstructions, developerInstructions, isolatedDynamicTools, ephemeral, environments, dynamicTools } = params("thread/start");
    assert.deepEqual([baseInstructions, developerInstructions, isolatedDynamicTools, ephemeral, environments], ["only this", "", true, true, []]);
    assert.deepEqual(dynamicTools.map((entry: { name: string }) => entry.name), ["look_up", "send_message"]);
    const items = params("thread/inject_items").items as Array<Record<string, any>>;
    assert.deepEqual(items.map((item) => item["call_id"] ?? item["role"]), ["user", "lost", "lost", "user", "user", "c", "c", "c_2", "c_2"]);
    assert.match(items[3]?.["content"][1].text, /a\.wav/);
    assert.doesNotMatch(JSON.stringify(items), /private/);
    assert.deepEqual([params("turn/start").input, params("turn/start").effort], [[], "high"]);
  }));

  it("names each failure without repeating what the service said", () => withDir("kou-chatgpt-", async (dir) => {
    const cases = [["usageLimitExceeded", 402], ["unauthorized", 401], ["serverOverloaded", 503], [{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, 503], ["badRequest", 403], ["other", 500]] as const;
    for (const [codexErrorInfo, statusCode] of cases) {
      const session = setup(dir, { steps: [{ error: { message: "raw detail", codexErrorInfo } }] }).start();
      await assert.rejects(step(session), (error: Error & { statusCode?: number }) => error.statusCode === statusCode && !error.message.includes("raw detail"));
      session.close();
    }
    const old = setup(dir, { version: "0.178.9" }).start();
    await assert.rejects(step(old), { statusCode: 424 });
    old.close();
  }));

  it("reports the plan, what is left of it and the models it offers", () => withDir("kou-chatgpt-", async (dir) => {
    const models = [{ model: "example-model", hidden: false, inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "unknown" }] }, { model: "old", hidden: true }];
    const { client } = setup(dir, { account: { type: "chatgpt" }, models });
    assert.deepEqual(await client.status(), { installed: true, signedIn: true, version: "0.179.0" });
    assert.deepEqual(await client.models(), [{ id: "example-model", images: true, reasoningLevels: ["low"] }]);
    const main = { limitId: "main", limitName: null, planType: "plus", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1767225600 }, secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: null } };
    const extra = { ...main, limitName: "Extra", secondary: null };
    assert.deepEqual(await setup(dir, { limits: { rateLimits: main, rateLimitsByLimitId: { main, extra } } }).client.limits(), { plan: "plus", windows: [
      { usedPercent: 12, minutes: 300, resetsAt: "2026-01-01T00:00:00.000Z" }, { usedPercent: 30, minutes: 10080 },
      { usedPercent: 12, name: "Extra", minutes: 300, resetsAt: "2026-01-01T00:00:00.000Z" },
    ] });
    assert.equal((await setup(dir, { account: { type: "apiKey" } }).client.status()).signedIn, false);
  }));
});
