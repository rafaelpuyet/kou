// Connectors: detect credentials already on the machine without leaking secrets, and hand over
// the credential only when imported. Unreadable files and unknown providers are reported, not invented.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectConnectors, extractCredential } from "./index.js";

const OPENCODE_KEY = "sk-opencode-secret-value";
const OPENCODE_OAUTH = "opencode-oauth-access-value";

/** A minimal JWT: only the payload matters, expiry comes from `exp`. */
function jwt(expSecondsFromNow: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })).toString("base64url");
  return `header.${payload}.signature`;
}

async function withHome(files: Record<string, unknown>, run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "kou-connectors-"));
  try {
    for (const [relative, body] of Object.entries(files)) {
      const path = join(home, relative);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, JSON.stringify(body), "utf-8");
    }
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const reportFor = async (home: string, id: string) => (await detectConnectors(home)).find((r) => r.id === id);

describe("connectors", () => {
  it("reports every connector as not found without files, and unknown providers hand over nothing", async () => {
    await withHome({}, async (home) => {
      const reports = await detectConnectors(home);
      assert.deepEqual(reports.map((r) => r.id), ["codex", "opencode"]);
      for (const report of reports) {
        assert.equal(report.found, false);
        assert.deepEqual(report.sources, []);
        assert.ok(report.reads.length > 0, "the paths it reads are declared even when missing");
      }
      await assert.rejects(extractCredential("missing", "missing:x", home));
      await assert.rejects(extractCredential("opencode", "opencode:deepseek", ""));
    });
  });

  it("offers only the OpenCode account, not the BYOK keys inside, and never reports secrets", async () => {
    await withHome(
      {
        ".local/share/opencode/auth.json": {
          opencode: { type: "oauth", access: OPENCODE_OAUTH, refresh: "refresh-value", expires: Date.now() + 3_600_000 },
          deepseek: { type: "key", key: OPENCODE_KEY },
        },
      },
      async (home) => {
        const report = await reportFor(home, "opencode");
        assert.deepEqual([report?.found, report?.sources.map((s) => s.id), report?.sources[0]?.status, report?.sources[0]?.provider], [
          true, ["opencode:opencode"], "ready", "opencode",
        ]);
        const dump = JSON.stringify(await detectConnectors(home));
        for (const secret of [OPENCODE_KEY, OPENCODE_OAUTH, "refresh-value"]) assert.equal(dump.includes(secret), false, `${secret} never travels`);
        const credential = await extractCredential("opencode", "opencode:opencode", home);
        assert.deepEqual([credential.apiKey, credential.baseURL, credential.apiKeyEnv], [OPENCODE_OAUTH, "https://opencode.ai/zen/go/v1", "OPENCODE_GO_API_KEY"]);
      },
    );
    await withHome({ ".local/share/opencode/auth.json": { deepseek: { type: "key", key: OPENCODE_KEY } } }, async (home) => {
      const report = await reportFor(home, "opencode");
      assert.deepEqual([report?.found, report?.detail, report?.sources], [true, "no-own-account", []]);
      await assert.rejects(extractCredential("opencode", "opencode:deepseek", home));
    });
  });

  it("still offers a session with an old date: existence is not validity, the probe decides", async () => {
    await withHome(
      { ".local/share/opencode/auth.json": { opencode: { type: "oauth", access: OPENCODE_OAUTH, expires: Date.now() - 1000 } } },
      async (home) => {
        const source = (await reportFor(home, "opencode"))?.sources[0];
        assert.equal(source?.status, "ready");
        assert.ok(source?.expiresAt !== undefined, "the date is reported, not used to decide");
        assert.equal((await extractCredential("opencode", "opencode:opencode", home)).apiKey, OPENCODE_OAUTH);
      },
    );
  });

  it("reports an empty credential or a missing one instead of inventing it", async () => {
    await withHome({ ".local/share/opencode/auth.json": { opencode: { type: "key", key: "" } } }, async (home) => {
      const source = (await reportFor(home, "opencode"))?.sources[0];
      assert.deepEqual([source?.status, source?.detail], ["unreadable", "empty-credential"]);
      await assert.rejects(extractCredential("opencode", "opencode:opencode", home));
    });
    await withHome({ ".codex/auth.json": { auth_mode: "chatgpt", OPENAI_API_KEY: null } }, async (home) => {
      const report = await reportFor(home, "codex");
      assert.deepEqual([report?.found, report?.detail, report?.sources], [true, "no-credential", []]);
    });
  });

  it("reads the Codex session with its expiry and still offers an old one", async () => {
    const session = jwt(1800);
    await withHome({ ".codex/auth.json": { auth_mode: "chatgpt", tokens: { access_token: session } } }, async (home) => {
      const source = (await reportFor(home, "codex"))?.sources[0];
      assert.deepEqual([source?.kind, source?.status], ["oauth", "ready"]);
      assert.ok(source?.expiresAt !== undefined && Date.parse(source.expiresAt) > Date.now());
      const credential = await extractCredential("codex", "codex:session", home);
      assert.deepEqual([credential.apiKey, credential.provider, credential.api, credential.env?.OPENAI_ACCESS_TOKEN], [session, "codex", "openai-responses", session]);
    });
    const old = jwt(-60);
    await withHome({ ".codex/auth.json": { tokens: { access_token: old } } }, async (home) => {
      assert.equal((await reportFor(home, "codex"))?.sources[0]?.status, "ready");
      assert.equal((await extractCredential("codex", "codex:session", home)).apiKey, old);
    });
  });
});
