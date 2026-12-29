// The official clients of this computer: turning one on, using its models, and who may use them.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { stepCountIs, tool, zodSchema } from "ai";
import { z } from "zod";
import { defaults } from "../../config/schema.js";
import { PushChannel } from "../../gateway/push/channel.js";
import { testModel } from "../../llm/connectors/probe.js";
import { withFallback } from "../../llm/fallback.js";
import { runOnce } from "../../llm/loop.js";
import { normalizeModelProfiles } from "../../llm/model-profiles.js";
import { closeClients } from "../../llm/native/access.js";
import type { NativeClient, NativeClientId, NativeEvent } from "../../llm/native/client.js";
import { replaceClients } from "../../llm/native/registry.js";
import { until, withDir, withEnv } from "../../testing/toolkit.js";
import { withNonInteractiveScope, withRunScope, withWorkerScope } from "../../tools/run-scope.js";
import type { AppBase } from "../app-bootstrap.js";
import { createCatalogHandlers } from "./app-catalog.js";
import { createModelsSubsystem } from "./app-models.js";

function fakeClient(id: NativeClientId) {
  const fake = { id, installed: true, signedIn: true, started: 0, closed: 0, answered: [] as unknown[] };
  const client: NativeClient = {
    id,
    label: `Example ${id}`,
    status: async () => ({ installed: fake.installed, signedIn: fake.signedIn, version: "1.0.0", account: "person@example.com" }),
    models: async () => [{ id: "big", context: 200_000, images: true, reasoningLevels: ["low", "high", "unknown"] }],
    start(request) {
      fake.started += 1;
      let step = 0;
      let closed = false;
      return {
        async *read(): AsyncGenerator<NativeEvent> {
          if (request.tools.length > 0 && step++ === 0) {
            yield { type: "tool-call", id: "a", name: "look_up", input: "{}" };
            yield { type: "finish", reason: "tool-calls" };
            return;
          }
          yield { type: "text", delta: `answer from ${id}` };
          yield { type: "finish", reason: "stop" };
        },
        answer: (results) => { fake.answered.push(...results); },
        close: () => { if (!closed) { closed = true; fake.closed += 1; } },
      };
    },
  };
  return { fake, client };
}

const lookUp = tool({ inputSchema: zodSchema(z.object({})), execute: async () => "found" });
const messages = [{ role: "user" as const, content: "hello" }];

/** An empty installation whose default profile uses Claude first and ChatGPT as its backup. */
async function installation(run: (app: {
  dir: string;
  claude: ReturnType<typeof fakeClient>["fake"];
  chatgpt: ReturnType<typeof fakeClient>["fake"];
  start: () => { models: ReturnType<typeof createModelsSubsystem>; handlers: ReturnType<typeof createCatalogHandlers> };
}) => Promise<void>): Promise<void> {
  await withDir("kou-clients-", async (dir) => {
    const cwd = process.cwd();
    const claude = fakeClient("claude");
    const chatgpt = fakeClient("chatgpt");
    const restore = replaceClients([claude.client, chatgpt.client]);
    process.chdir(dir);
    try {
      await withEnv({ PROVIDER: undefined, BASE_URL: undefined, API_KEY: undefined }, () => run({
        dir,
        claude: claude.fake,
        chatgpt: chatgpt.fake,
        start: () => {
          const config = { ...defaults, dataDir: dir, modelProfiles: normalizeModelProfiles({
            default: { name: "Default", primary: { provider: "claude", model: "big" }, fallback: { provider: "chatgpt", model: "big" } },
          }) };
          const models = createModelsSubsystem({ config, dataDir: dir });
          return { models, handlers: createCatalogHandlers({ base: { dataDir: dir, state: { catalogCache: null } } as unknown as AppBase, models }) };
        },
      }));
    } finally {
      restore();
      process.chdir(cwd);
    }
  });
}

type App = ReturnType<Parameters<Parameters<typeof installation>[0]>[0]["start"]>;
const listed = async ({ handlers }: App) => (await handlers.catalog() as { providers: Array<Record<string, unknown>> }).providers;

/** One run of the default profile, with its backup. */
async function say({ models }: App, tools?: { look_up: typeof lookUp }) {
  const chosen = models.resolveModel();
  assert.equal(chosen.modelError, undefined);
  const done = await withFallback({ primary: chosen.model, fallback: chosen.fallback, backoffMs: 0, run: (ref) =>
    runOnce({ model: models.createProviderFor(ref).model, messages, stopWhen: stepCountIs(3), ...(tools ? { tools } : {}) }) });
  return done.result.text;
}

it("turns a client on, offers its models and runs a turn with Kou's tools; the choice survives a restart", () =>
  installation(async ({ dir, claude, start }) => {
    const app = start();
    assert.deepEqual(await listed(app), [], "nothing is on by default");
    claude.signedIn = false;
    assert.deepEqual(await app.handlers.clients.change("claude", { enabled: true }), { error: "signed_out" });
    claude.installed = false;
    assert.deepEqual(await app.handlers.clients.change("claude", { enabled: true }), { error: "not_installed" });
    assert.equal(existsSync(join(dir, "official-clients.json")), false);
    Object.assign(claude, { installed: true, signedIn: true });
    assert.deepEqual(await app.handlers.clients.change("claude", { enabled: true }),
      { id: "claude", label: "Example claude", installed: true, signedIn: true, version: "1.0.0", enabled: true, routines: false });

    const [provider] = await listed(app);
    assert.deepEqual(provider, { name: "claude", label: "Example claude", baseURL: "", origin: "account", decisionModels: [],
      models: [{ id: "claude/big", context: 200_000, images: true, reasoning: true, reasoningLevels: ["low", "high"] }] });
    await until(() => app.models.resolveModel().contextWindowOverride === 200_000);
    assert.equal(app.models.resolveModel().capabilities.vision, true);

    assert.equal(await say(app, { look_up: lookUp }), "answer from claude");
    assert.deepEqual([claude.started, claude.answered.length, claude.closed], [1, 1, 1]);
    assert.equal((await testModel("claude/big", () => app.models.createProviderFor("claude/big").model)).ok, true);
    assert.equal(claude.closed, 2, "a test of the model ends the client too");
    assert.match(readFileSync(join(dir, "usage.jsonl"), "utf8"), /"provider":"claude","model":"big","outcome":"ok"/);

    const file = join(dir, "official-clients.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), later: { enabled: true } }));
    const again = start();
    assert.deepEqual((await listed(again)).map(({ name }) => name), ["claude"]);
    await again.handlers.clients.change("claude", { routines: true });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { claude: { enabled: true, routines: true }, later: { enabled: true } });
  }));

it("lets the backup answer when the client is off, and in routines and their helpers until they are allowed", () =>
  installation(async ({ claude, start }) => {
    const app = start();
    for (const id of ["claude", "chatgpt"]) await app.handlers.clients.change(id, { enabled: true });
    const routine = <T>(fn: () => Promise<T>) => withRunScope({ sendRef: { used: false, silent: false }, routineName: "example" }, fn);
    assert.equal(await say(app), "answer from claude");
    assert.equal(await withWorkerScope(() => say(app)), "answer from claude", "a chat helper may use it");
    const before = claude.started;
    assert.equal(await routine(() => say(app)), "answer from chatgpt");
    assert.equal(await routine(() => withWorkerScope(() => withNonInteractiveScope(() => say(app)))), "answer from chatgpt");
    assert.equal(claude.started, before);
    await app.handlers.clients.change("claude", { routines: true });
    assert.equal(await routine(() => say(app)), "answer from claude");

    await app.handlers.providers.remove("claude");
    assert.deepEqual((await listed(app)).map(({ name }) => name), ["chatgpt"]);
    assert.equal(await say(app), "answer from chatgpt");
    await app.handlers.clients.change("chatgpt", { enabled: false });
    assert.equal(app.models.resolveModel().modelError, "Example claude is turned off in this installation");
  }));

it("never uses Antigravity in routines, whatever is asked or saved", () =>
  withDir("kou-clients-", async (dir) => {
    const { fake, client } = fakeClient("antigravity");
    const restore = replaceClients([client]);
    try {
      await writeFile(join(dir, "official-clients.json"), JSON.stringify({ antigravity: { enabled: true, routines: true } }));
      const models = createModelsSubsystem({ config: { ...defaults, dataDir: dir }, dataDir: dir });
      const { clients } = createCatalogHandlers({ base: { dataDir: dir, state: { catalogCache: null } } as unknown as AppBase, models });
      const changed = await clients.change("antigravity", { routines: true });
      assert.equal(changed !== undefined && "routines" in changed && changed.routines, false);
      const ask = () => runOnce({ model: models.createProviderFor("antigravity/big").model, messages, stopWhen: stepCountIs(1) });
      assert.equal((await ask()).text, "answer from antigravity");
      await assert.rejects(withRunScope({ sendRef: { used: false, silent: false }, routineName: "example" }, ask));
      assert.equal(fake.started, 1);
    } finally {
      restore();
    }
  }));

it("ends a client that is waiting for a tool when it is turned off or Kou closes", () =>
  installation(async ({ claude, start }) => {
    const app = start();
    for (const end of [() => app.handlers.clients.change("claude", { enabled: false }), async () => closeClients()]) {
      await app.handlers.clients.change("claude", { enabled: true });
      const before = claude.closed;
      let release!: () => void;
      const held = new Promise<string>((resolve) => { release = () => resolve("late"); });
      let waiting = false;
      const slow = tool({ inputSchema: zodSchema(z.object({})), execute: () => { waiting = true; return held; } });
      const run = runOnce({ model: app.models.createProviderFor("claude/big").model, messages, tools: { look_up: slow }, stopWhen: stepCountIs(1) });
      await until(() => waiting);
      await end();
      assert.equal(claude.closed, before + 1);
      release();
      await run.catch(() => undefined);
    }
  }));

it("leaves a provider of the installation with the same name alone", () =>
  installation(async ({ dir, claude, start }) => {
    const app = start();
    await app.handlers.clients.change("claude", { enabled: true });
    await writeFile(join(dir, "providers.json"), JSON.stringify({ claude: { api: "openai-completions", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "", models: ["own"] } }));
    await app.handlers.connectors.detect();
    assert.equal(app.models.createProviderFor("claude/own").baseURL, "http://127.0.0.1:9/v1");
    assert.deepEqual((await listed(app)).map(({ name, origin }) => [name, origin]), [["claude", "config"]]);
    assert.deepEqual(await app.handlers.clients.change("claude", { enabled: true }), { error: "name_taken" });
    assert.equal(claude.started, 0);
  }));

it("serves the clients over HTTP to paired devices, without account details", () =>
  installation(async ({ dir, chatgpt, start }) => {
    const channel = new PushChannel({ port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, clients: start().handlers.clients });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      assert.equal((await fetch(`${base}/clients`)).status, 401);
      const paired = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: channel.store.newPairCode(), name: "Test phone" }) });
      const { token } = await paired.json() as { token: string };
      const call = async (path: string, body?: unknown) => {
        const res = await fetch(base + path, { method: body === undefined ? "GET" : "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return [res.status, await res.json()] as const;
      };
      const chat = { id: "chatgpt", label: "Example chatgpt", installed: true, signedIn: true, version: "1.0.0", enabled: false, routines: true };
      assert.deepEqual(await call("/clients"), [200, { clients: [{ ...chat, id: "claude", label: "Example claude", routines: false }, chat] }]);
      assert.deepEqual(await call("/clients/chatgpt", { enabled: true }), [200, { ...chat, enabled: true }]);
      chatgpt.signedIn = false;
      assert.deepEqual(await call("/clients/chatgpt", { enabled: true }), [400, { error: "signed_out" }]);
      assert.equal((await call("/clients/other", { enabled: true }))[0], 404);
      assert.equal((await call("/clients/chatgpt", { enabled: true, extra: 1 }))[0], 400);
    } finally {
      await channel.stop();
    }
  }));
