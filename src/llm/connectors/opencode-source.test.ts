// OpenCode's current app keeps linked accounts in `opencode.db` (`credential.active = 1` marks
// the one in use); older files store the account under `opencode-go` or `opencode` in `auth.json`.
// Both resolve to the OpenCode Go provider, each only from its own entry; Zen reads the same account.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { companionOf, extractCredential } from "./index.js";
import { opencodeConnector, opencodeZenConnector } from "./opencode.js";

const AUTH_PATH = ".local/share/opencode/auth.json";

async function withAuth(body: Record<string, unknown>, run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "kou-opencode-"));
  try {
    const path = join(home, AUTH_PATH);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, JSON.stringify(body), "utf-8");
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe("OpenCode account source", () => {
  it("detects opencode-go first and extracts it with the OpenCode Go provider mapping", async () => {
    const goKey = "opencode-go-key-value";
    const oldKey = "opencode-old-key-value";
    await withAuth(
      {
        "opencode-go": { type: "key", key: goKey },
        opencode: { type: "key", key: oldKey },
        deepseek: { type: "key", key: "third-party-byok-value" },
      },
      async (home) => {
        const report = await opencodeConnector.detect(home);
        assert.deepEqual(
          [report.found, report.sources.map((s) => s.id), report.sources[0]?.status, report.sources[0]?.provider],
          [true, ["opencode:opencode-go"], "ready", "opencode"],
        );
        assert.equal(JSON.stringify(report).includes(goKey), false);
        assert.equal(JSON.stringify(report).includes(oldKey), false);
        assert.equal(JSON.stringify(report).includes("third-party-byok-value"), false);

        const current = await opencodeConnector.extract(home, "opencode:opencode-go");
        assert.deepEqual(
          [current.provider, current.apiKey, current.baseURL, current.apiKeyEnv],
          ["opencode", goKey, "https://opencode.ai/zen/go/v1", "OPENCODE_GO_API_KEY"],
        );
        const old = await opencodeConnector.extract(home, "opencode:opencode");
        assert.deepEqual([old.provider, old.apiKey, old.baseURL], ["opencode", oldKey, "https://opencode.ai/zen/go/v1"]);
        await assert.rejects(opencodeConnector.extract(home, "opencode:deepseek"));
      },
    );
  });

  it("keeps explicit source ids strict so one account never resolves to another", async () => {
    const goKey = "opencode-go-key-value";
    await withAuth({ "opencode-go": { type: "key", key: goKey } }, async (home) => {
      await assert.rejects(opencodeConnector.extract(home, "opencode:opencode"), /source not found/);
    });
    const oldKey = "opencode-old-key-value";
    await withAuth(
      { opencode: { type: "key", key: oldKey }, "opencode-go": { type: "key", key: "" } },
      async (home) => {
        const report = await opencodeConnector.detect(home);
        assert.deepEqual(
          [report.sources.map((s) => s.id), report.sources[0]?.status, report.sources[0]?.detail],
          [["opencode:opencode-go"], "unreadable", "empty-credential"],
        );
        await assert.rejects(opencodeConnector.extract(home, "opencode:opencode-go"), /empty credential/);
        assert.equal((await opencodeConnector.extract(home, "opencode:opencode")).apiKey, oldKey);
      },
    );
  });

  it("resolves Go and Zen from the same account, and neither link resolves to the other", async () => {
    const key = "opencode-account-key-value";
    for (const account of ["opencode-go", "opencode"]) {
      await withAuth({ [account]: { type: "key", key } }, async (home) => {
        const zen = companionOf({ connector: "opencode", source: `opencode:${account}` })!;
        const credential = await extractCredential(zen.connector, zen.source, home);
        assert.deepEqual(
          [zen.provider, credential.provider, credential.apiKey, credential.baseURL, credential.apiKeyEnv],
          ["opencode-zen", "opencode-zen", key, "https://opencode.ai/inference/openai/v1", "OPENCODE_ZEN_API_KEY"],
        );
        assert.equal((await extractCredential("opencode", `opencode:${account}`, home)).baseURL, "https://opencode.ai/zen/go/v1");
        await assert.rejects(extractCredential("opencode-zen", `opencode:${account}`, home));
        await assert.rejects(extractCredential("opencode", zen.source, home));
      });
    }
    assert.equal(companionOf({ connector: "codex", source: "codex:session" }), undefined);
  });

  it("follows the active account in OpenCode's store and keeps auth.json as fallback", async () => {
    const home = await mkdtemp(join(tmpdir(), "kou-opencode-"));
    try {
      const dir = join(home, ".local/share/opencode");
      await mkdir(dir, { recursive: true });
      await writeFile(join(home, AUTH_PATH), JSON.stringify({ "opencode-go": { type: "key", key: "legacy-linked-key" } }), "utf-8");
      const dbPath = join(dir, "opencode.db");
      const db = new DatabaseSync(dbPath);
      db.exec("create table credential (id text, integration_id text, label text, value text, active integer)");
      const insert = db.prepare("insert into credential values (?, ?, ?, ?, ?)");
      const oauth = (access: string, refresh: string) =>
        JSON.stringify({ type: "oauth", access, refresh, expires: Date.now() + 3_600_000 });
      insert.run("cred_a", "opencode", "Default", oauth("active-account-token", "refresh-secret"), 1);
      insert.run("cred_b", "opencode", "Default", oauth("other-account-token", "other-secret"), 0);
      db.close();

      const report = await opencodeConnector.detect(home);
      assert.deepEqual(
        [report.found, report.sources.map((s) => s.id), report.sources[0]?.kind, report.sources[0]?.status, report.sources[0]?.provider],
        [true, ["opencode:active"], "oauth", "ready", "opencode"],
      );
      for (const secret of ["active-account-token", "refresh-secret", "other-account-token", "legacy-linked-key"]) {
        assert.equal(JSON.stringify(report).includes(secret), false, "detection never reports secrets");
      }

      // A link saved before this change follows the active account too.
      assert.equal((await opencodeConnector.extract(home, "opencode:opencode-go")).apiKey, "active-account-token");
      const zen = companionOf({ connector: "opencode", source: "opencode:active" })!;
      const zenCredential = await extractCredential(zen.connector, zen.source, home);
      assert.deepEqual(
        [zenCredential.provider, zenCredential.apiKey, zenCredential.baseURL],
        ["opencode-zen", "active-account-token", "https://opencode.ai/inference/openai/v1"],
      );

      // Switching the active account in OpenCode takes effect on the next read.
      const switched = new DatabaseSync(dbPath);
      switched.exec("update credential set active = case id when 'cred_a' then 0 when 'cred_b' then 1 end");
      switched.close();
      assert.equal((await opencodeConnector.extract(home, "opencode:active")).apiKey, "other-account-token");

      // Without an active row the legacy file still answers.
      const cleared = new DatabaseSync(dbPath);
      cleared.exec("update credential set active = 0");
      cleared.close();
      assert.equal((await opencodeConnector.extract(home, "opencode:opencode-go")).apiKey, "legacy-linked-key");
      assert.deepEqual((await opencodeConnector.detect(home)).sources.map((s) => s.id), ["opencode:opencode-go"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
