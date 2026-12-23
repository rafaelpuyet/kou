import assert from "node:assert/strict";
import { it } from "node:test";
import { PushChannel } from "./channel.js";
import { withDir } from "../../testing/toolkit.js";

const SECRET = "sk-synthetic-secret-111";
const ACCOUNT = "acct-synthetic-secret-222";

const CREDENTIAL = {
  provider: "synthetic",
  baseURL: "https://api.example.com/v1",
  api: "openai-completions",
  apiKeyEnv: "SYNTHETIC_API_KEY",
  apiKey: SECRET,
  models: ["synthetic-model"],
  env: { SYNTHETIC_ACCOUNT: ACCOUNT },
};

async function post(base: string, body: unknown, token = ""): Promise<Response> {
  return fetch(`${base}/connectors/import`, {
    method: "POST",
    headers: {
      ...(token === "" ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function pair(channel: PushChannel, base: string): Promise<string> {
  const response = await fetch(`${base}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: channel.store.newPairCode(), name: "Test phone" }),
  });
  return ((await response.json()) as { token: string }).token;
}

it("exposes only allowlisted connector metadata and omits the secret and env", () =>
  withDir("kou-connectors-import-", async (dir) => {
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      printPairing: false,
      connectors: {
        declare: () => [],
        detect: async () => [],
        extract: async () => CREDENTIAL,
        test: async () => ({ ok: true, model: "synthetic-model", ms: 12 }),
      },
    });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const token = await pair(channel, base);
      const response = await post(base, { connector: "synthetic", source: "synthetic:one" }, token);
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.ok(!text.includes(SECRET));
      assert.ok(!text.includes(ACCOUNT));
      assert.deepEqual(JSON.parse(text), {
        provider: "synthetic",
        baseURL: "https://api.example.com/v1",
        api: "openai-completions",
        apiKeyEnv: "SYNTHETIC_API_KEY",
        apiKey: "",
        models: ["synthetic-model"],
        test: { ok: true, model: "synthetic-model", ms: 12 },
      });
    } finally {
      channel.stop();
    }
  }));

it("removes a provider only with a paired device and a name", () =>
  withDir("kou-providers-remove-", async (dir) => {
    const removed: string[] = [];
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      printPairing: false,
      providers: {
        remove: (name) => {
          removed.push(name);
        },
      },
    });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const denied = await fetch(`${base}/providers`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "opencode" }),
      });
      assert.equal(denied.status, 401);
      const token = await pair(channel, base);
      const missing = await fetch(`${base}/providers`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(missing.status, 400);
      const response = await fetch(`${base}/providers`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: " opencode " }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.deepEqual(removed, ["opencode"]);
    } finally {
      channel.stop();
    }
  }));

it("links an account whose check fails and replaces error details with generic codes", () =>
  withDir("kou-connectors-import-", async (dir) => {
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      printPairing: false,
      connectors: {
        declare: () => [],
        detect: async () => [],
        extract: async (_connector, source) => {
          if (source === "extract-throws") throw new Error(`bad key ${SECRET} for ${ACCOUNT}`);
          if (source === "test-throws") return { ...CREDENTIAL, provider: "test-throws" };
          return CREDENTIAL;
        },
        test: async (credential) => {
          if (credential.provider === "test-throws") throw new Error(`probe failed for ${SECRET}`);
          return { ok: false, model: "synthetic-model", ms: 4, error: `401 invalid ${SECRET} for ${ACCOUNT}` };
        },
      },
    });
    const base = `http://127.0.0.1:${await channel.listen()}`;
    try {
      const token = await pair(channel, base);
      for (const [source, status, code] of [
        ["extract-throws", 400, "import_failed"],
        ["test-throws", 200, "test_failed"],
        ["test-fails", 200, "test_failed"],
      ] as const) {
        const response = await post(base, { connector: "synthetic", source }, token);
        assert.equal(response.status, status, source);
        const text = await response.text();
        assert.ok(!text.includes(SECRET), source);
        assert.ok(!text.includes(ACCOUNT), source);
        const body = JSON.parse(text) as { error?: string; test?: { error?: string } };
        assert.equal(source.startsWith("test-") ? body.test?.error : body.error, code, source);
      }
    } finally {
      channel.stop();
    }
  }));
