// The first run over HTTP: any paired app reads the same state and finishes it once.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { SetupFinishResponse, SetupState } from "@kou/protocol";
import type { AppBase } from "../../app/app-bootstrap.js";
import { createSetupHandlers } from "../../app/app-setup.js";
import { createModelsSubsystem } from "../../app/models/app-models.js";
import { defaults } from "../../config/schema.js";
import { MemoryProvisioner } from "../../memory/search/provisioning.js";
import { appendMessages, defaultSessionId, listSessions, loadTranscript } from "../../session/index.js";
import { withDir, withEnv } from "../../testing/toolkit.js";
import { VoiceProvisioner } from "../../voice/provisioning.js";
import { auth, post, rig } from "../push-test-helpers.js";

const TARGET = { provider: "openai", model: "chat-model", reasoning: "provider-default", contextWindow: null };

async function installation(dir: string, run: (app: {
  state: () => Promise<SetupState>;
  finish: (body: unknown) => Promise<Response>;
  chooseModel: () => Promise<void>;
}) => Promise<void>): Promise<void> {
  await withEnv({ PROVIDER: undefined, BASE_URL: undefined, API_KEY: undefined, OPENAI_API_KEY: "synthetic" }, async () => {
    const models = createModelsSubsystem({ config: { ...defaults, dataDir: dir }, dataDir: dir } as unknown as AppBase);
    const setup = createSetupHandlers({ base: { dataDir: dir }, models, voice: new VoiceProvisioner(dir), memory: new MemoryProvisioner() });
    const app = await rig(dir, { dataDir: dir, setup });
    try {
      await run({
        state: async () => (await (await fetch(`${app.base}/setup`, { headers: auth(app.token) })).json()) as SetupState,
        finish: (body) => post(app.base, "/setup/finish", body, app.token),
        chooseModel: async () => { models.modelProfiles["default"]!.primary = TARGET; },
      });
    } finally {
      app.close();
    }
  });
}

describe("first run", () => {
  it("goes from the model to the sessions, opens them with their context and survives a repeated request", () =>
    withDir("kou-setup-", async (dir) => {
      const sessions = [{ name: "Studies", context: "Prepares a biology exam in June." }, { name: "Home" }];
      await installation(dir, async ({ state, finish, chooseModel }) => {
        const first = await state();
        assert.deepEqual([first.step, first.model], ["model", null]);
        assert.deepEqual(first.downloads.map((item) => item.id), ["tts", "stt", "embedder", "reranker"]);
        await chooseModel();
        const second = await state();
        assert.deepEqual([second.step, second.model], ["sessions", { provider: "openai", model: "chat-model" }]);
        assert.equal((await finish({ sessions: [{ name: "Good" }, { name: " " }] })).status, 400);
        assert.deepEqual(listSessions(dir).map((session) => session.name), ["Kou"], "an invalid request opens nothing");

        const done = (await (await finish({ sessions })).json()) as SetupFinishResponse;
        assert.equal(done.state.step, "done");
        assert.deepEqual(done.sessions.map((session) => [session.name, session.default]), [["Studies", true], ["Home", false]]);
      });
      await installation(dir, async ({ state, finish }) => {
        assert.equal((await state()).step, "done", "it stays finished after a restart, even without a model");
        assert.equal((await finish({ sessions })).status, 200);
      });
      assert.deepEqual(listSessions(dir).map((session) => session.name), ["Studies", "Home"]);
      const transcript = await loadTranscript(dir, defaultSessionId(dir));
      assert.equal(transcript.length, 1);
      assert.match(transcript[0]!.content, /biology exam/);
      assert.equal(transcript[0]!.name, "harness", "it is never taken for the person's words");
    }));

  it("never appears for an upgraded installation or once the person has written in a chat", async () => {
    await withDir("kou-setup-old-", async (dir) => {
      const db = new DatabaseSync(join(dir, "kou.db"));
      db.exec(readFileSync(new URL("../../testing/fixtures/release-0.1.0.sql", import.meta.url), "utf8"));
      db.close();
      await installation(dir, async ({ state }) => assert.equal((await state()).step, "done"));
    });
    await withDir("kou-setup-chat-", async (dir) => {
      await installation(dir, async ({ state }) => {
        const id = defaultSessionId(dir);
        await appendMessages(dir, id, [{ role: "user", name: "routine", content: "[routine:x] Failed: no model" }]);
        assert.equal((await state()).step, "model", "a background note is not the person writing");
        await appendMessages(dir, id, [{ role: "user", content: "hello" }]);
        assert.equal((await state()).step, "done");
      });
    });
  });
});
