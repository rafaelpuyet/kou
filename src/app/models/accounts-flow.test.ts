// One OpenCode account serves two providers: linking it, starting an installation linked before
// Zen existed, and removing either.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { clearCredentials, hasCredentialSource } from "../../llm/credentials.js";
import { withDir } from "../../testing/tmp.js";
import { withEnv } from "../../testing/toolkit.js";
import type { AppBase } from "../app-bootstrap.js";
import { restoreAccounts } from "./accounts.js";
import { createCatalogHandlers } from "./app-catalog.js";
import type { ModelsSubsystem } from "./app-models.js";

const KEY = "synthetic-opencode-key";

/** An installation in its own folder, whose OpenCode answers `/models` for Go and Zen. */
async function installation(run: (app: {
  dir: string;
  handlers: ReturnType<typeof createCatalogHandlers>;
  restart: () => Promise<void>;
  json: (file: string) => Record<string, unknown>;
  down: Set<string>;
}) => Promise<void>): Promise<void> {
  await withDir("kou-accounts-", async (dir) => {
    await mkdir(join(dir, ".local/share/opencode"), { recursive: true });
    await writeFile(join(dir, ".local/share/opencode/auth.json"), JSON.stringify({ "opencode-go": { type: "key", key: KEY } }));
    const cwd = process.cwd();
    const realFetch = globalThis.fetch;
    const down = new Set<string>();
    globalThis.fetch = (async (input: unknown) => {
      const name = String(input).includes("/zen/go/") ? "go" : "zen";
      if (down.has(name)) return new Response("down", { status: 500 });
      return new Response(JSON.stringify({ data: [{ id: `${name}-model`, type: "chat" }] }));
    }) as typeof fetch;
    const models = { forgetProviderCapabilities: () => undefined, refreshCapabilities: async () => undefined } as unknown as ModelsSubsystem;
    process.chdir(dir);
    clearCredentials();
    try {
      await withEnv({ USERPROFILE: dir, HOME: dir, KOU_CONNECTOR_SOURCES: undefined, KOU_CONNECTOR_SOURCE: undefined }, () => run({
        dir,
        handlers: createCatalogHandlers({ base: { dataDir: dir, state: { catalogCache: null } } as unknown as AppBase, models }),
        restart: async () => { clearCredentials(); await restoreAccounts(dir); },
        json: (file) => existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown> : {},
        down,
      }));
    } finally {
      clearCredentials();
      process.chdir(cwd);
      globalThis.fetch = realFetch;
    }
  });
}

const listed = async (handlers: ReturnType<typeof createCatalogHandlers>) =>
  ((await handlers.catalog()) as { providers: Array<{ name: string; models: Array<{ id: string }> }> }).providers
    .map((provider) => [provider.name, ...provider.models.map((model) => model.id)]);

it("lists Go and Zen from one link, each on its own", () =>
  installation(async ({ dir, handlers, restart, down }) => {
    const credential = await handlers.connectors.extract("opencode", "opencode:opencode-go");
    assert.equal(credential.provider, "opencode", "the link itself is still Go");
    down.add("zen");
    assert.deepEqual(await listed(handlers), [["opencode", "opencode/go-model"], ["opencode-zen"]]);
    down.clear();
    await handlers.connectors.detect();
    assert.deepEqual(await listed(handlers), [["opencode", "opencode/go-model"], ["opencode-zen", "opencode-zen/zen-model"]]);
    await restart();
    assert.deepEqual([hasCredentialSource("opencode"), hasCredentialSource("opencode-zen")], [true, true]);
    for (const file of ["providers.json", "connector-sources.json"]) assert.equal(readFileSync(join(dir, file), "utf8").includes(KEY), false);
  }));

it("lists a linked account again when the installation lost its provider file, and never one removed", () =>
  installation(async ({ dir, handlers, restart, json }) => {
    await handlers.connectors.extract("opencode", "opencode:opencode-go");
    const linked = json("providers.json");
    await rm(join(dir, "providers.json"));
    await restart();
    assert.deepEqual(json("providers.json"), linked);
    await handlers.providers.remove("opencode-zen");
    await rm(join(dir, "providers.json"));
    await restart();
    assert.deepEqual(Object.keys(json("providers.json")), ["opencode"]);
  }));

it("gives Zen to an account linked by an older version, and does not bring it back once removed", () =>
  installation(async ({ dir, handlers, restart, json }) => {
    const go = { api: "openai-completions", baseURL: "https://opencode.ai/zen/go/v1", apiKeyEnv: "OPENCODE_GO_API_KEY", source: { connector: "opencode", source: "opencode:opencode-go" } };
    await writeFile(join(dir, "providers.json"), JSON.stringify({ opencode: go }));
    await writeFile(join(dir, "connector-sources.json"), JSON.stringify({ opencode: go.source }));
    await restart();
    assert.deepEqual(json("providers.json")["opencode"], go, "Go stays as it was");
    assert.deepEqual((await listed(handlers)).map(([name]) => name), ["opencode", "opencode-zen"]);

    await handlers.providers.remove("opencode-zen");
    await restart();
    assert.deepEqual([hasCredentialSource("opencode"), hasCredentialSource("opencode-zen")], [true, false]);
    assert.deepEqual(Object.keys(json("providers.json")), ["opencode"]);

    await handlers.connectors.extract("opencode", "opencode:opencode-go");
    assert.equal(hasCredentialSource("opencode-zen"), true, "linking the account again offers both");
    await handlers.providers.remove("opencode");
    await restart();
    assert.deepEqual([json("providers.json"), hasCredentialSource("opencode"), hasCredentialSource("opencode-zen")], [{}, false, false], "removing the account removes both");
  }));

it("keeps an unlinked account out while a client still declares it, until the person links it again", () =>
  installation(async ({ handlers, restart, json }) => {
    await handlers.connectors.extract("opencode", "opencode:opencode-go");
    await withEnv({ KOU_CONNECTOR_SOURCES: "opencode:opencode-go,opencode-zen:opencode-go" }, async () => {
      const linked = () => [hasCredentialSource("opencode"), hasCredentialSource("opencode-zen")];
      await restart();
      assert.deepEqual(linked(), [true, true]);
      await handlers.providers.remove("opencode");
      await handlers.providers.remove("opencode");
      await restart();
      assert.deepEqual([linked(), json("providers.json")], [[false, false], {}]);
      await handlers.connectors.extract("opencode", "opencode:opencode-go");
      await restart();
      assert.deepEqual(linked(), [true, true]);
    });
  }));
