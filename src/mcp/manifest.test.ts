import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { withDir } from "../testing/toolkit.js";
import {
  listMcpServers,
  McpManifestError,
  removeMcpServer,
  setMcpServerAccess,
  upsertMcpServer,
} from "./manifest.js";

const readManifest = (dir: string) =>
  JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")) as {
    mcpServers?: Record<string, Record<string, unknown>>;
    servers?: Record<string, Record<string, unknown>>;
    extra?: number;
  };

it("creates, updates and removes servers preserving secrets, access and shape", () =>
  withDir("kou-mcp-manifest-", async (dir) => {
    upsertMcpServer(dir, {
      name: "remote",
      url: "https://mcp.example/sse",
      headers: { Authorization: "Bearer secret-header" },
    });
    upsertMcpServer(dir, {
      name: "local",
      command: "node",
      args: ["server.js", "--flag"],
      env: { API_TOKEN: "secret-env" },
    });
    const file = join(dir, "mcp.json");
    assert.equal(existsSync(join(dir, "kou.config.json")), false, "only mcp.json is written");
    const raw = readManifest(dir);
    assert.deepEqual(raw.mcpServers?.["remote"], {
      url: "https://mcp.example/sse",
      headers: { Authorization: "Bearer secret-header" },
    });
    assert.deepEqual(raw.mcpServers?.["local"], {
      command: "node",
      args: ["server.js", "--flag"],
      env: { API_TOKEN: "secret-env" },
    });

    const listed = listMcpServers(dir, {}, [{ name: "local", active: true, tools: ["search"] }]);
    assert.deepEqual(
      listed.map((server) => [server.name, server.transport, server.hasEnv, server.hasHeaders, server.active, server.tools]),
      [["remote", "http", false, true, false, []], ["local", "stdio", true, false, true, ["search"]]],
    );
    const serialized = JSON.stringify(listed);
    for (const secret of ["secret-header", "secret-env", "Authorization", "API_TOKEN"]) {
      assert.equal(serialized.includes(secret), false, `${secret} never travels`);
    }

    // Updating the URL keeps omitted headers and access; providing headers replaces them.
    setMcpServerAccess(dir, "remote", { readOnly: true, tools: { query: "deny" } });
    upsertMcpServer(dir, { name: "remote", url: "https://mcp.example/v2" });
    let entry = readManifest(dir).mcpServers?.["remote"];
    assert.equal(entry?.["url"], "https://mcp.example/v2");
    assert.deepEqual(entry?.["headers"], { Authorization: "Bearer secret-header" });
    assert.deepEqual(entry?.["kouAccess"], { readOnly: true, ask: false, tools: { query: "deny" } });
    upsertMcpServer(dir, { name: "remote", url: "https://mcp.example/v2", headers: { "X-Api-Key": "new-secret" } });
    assert.deepEqual(readManifest(dir).mcpServers?.["remote"]?.["headers"], { "X-Api-Key": "new-secret" });

    // Access merges: provided fields override, tool rules accumulate.
    setMcpServerAccess(dir, "remote", { ask: true, tools: { write: "ask" } });
    assert.deepEqual(readManifest(dir).mcpServers?.["remote"]?.["kouAccess"], {
      readOnly: true,
      ask: true,
      tools: { query: "deny", write: "ask" },
    });
    setMcpServerAccess(dir, "remote", { readOnly: false });
    assert.deepEqual(readManifest(dir).mcpServers?.["remote"]?.["kouAccess"], {
      readOnly: false,
      ask: true,
      tools: { query: "deny", write: "ask" },
    });

    // Switching transport clears the old transport fields.
    upsertMcpServer(dir, { name: "remote", command: "npx", args: ["mcp"] });
    entry = readManifest(dir).mcpServers?.["remote"];
    assert.equal(entry?.["url"], undefined);
    assert.equal(entry?.["command"], "npx");

    removeMcpServer(dir, "remote");
    assert.equal(readManifest(dir).mcpServers?.["remote"], undefined);
    assert.ok(readManifest(dir).mcpServers?.["local"]);
    assert.throws(
      () => removeMcpServer(dir, "remote"),
      (err: unknown) => err instanceof McpManifestError && err.status === 404,
    );
  }));

it("rejects invalid input and corrupt manifests without touching the file, and lists sources", () =>
  withDir("kou-mcp-manifest-invalid-", async (dir) => {
    const file = join(dir, "mcp.json");
    writeFileSync(file, JSON.stringify({ servers: { old: { url: "https://old.example/mcp" } }, extra: 1 }));
    upsertMcpServer(dir, { name: "fresh", url: "http://127.0.0.1:9000/mcp" });
    const raw = readManifest(dir);
    assert.deepEqual([raw.servers?.["fresh"]?.["url"], raw.servers?.["old"]?.["url"], raw.extra], [
      "http://127.0.0.1:9000/mcp", "https://old.example/mcp", 1,
    ]);
    const before = readFileSync(file, "utf8");
    for (const bad of [
      { name: "bad name", url: "https://x.example" },
      { name: "__proto__", url: "https://x.example" },
      { name: "x", url: "http://remote.example/mcp" },
      { name: "x", url: "https://user:pass@x.example" },
      { name: "x", url: "https://x.example/?q=1" },
      { name: "x", command: "   " },
      { name: "x", command: "node", args: [1] },
      { name: "x", command: "node", env: { A: 1 } },
      { name: "x", url: "https://x.example", command: "node" },
      { name: "x" },
      { name: "x", url: "https://x.example", extra: true },
    ]) assert.throws(() => upsertMcpServer(dir, bad), McpManifestError);
    for (const bad of [{ tools: { t: "allow" } }, { readOnly: "yes" }, { extra: true }]) {
      assert.throws(() => setMcpServerAccess(dir, "fresh", bad), McpManifestError);
    }
    assert.throws(() => setMcpServerAccess(dir, "missing", { ask: true }), (err: unknown) => err instanceof McpManifestError && err.status === 404);
    assert.equal(readFileSync(file, "utf8"), before, "invalid writes leave the manifest untouched");
    writeFileSync(file, "{ not json");
    assert.throws(() => upsertMcpServer(dir, { name: "x", url: "https://x.example" }), /not valid JSON/);
    assert.equal(readFileSync(file, "utf8"), "{ not json");
    const listed = listMcpServers(
      dir,
      { mcp: { fromConfig: { url: "https://config.example/mcp" } } },
      [],
      { MCP_SERVERS: JSON.stringify({ fromEnv: { url: "https://env.example/mcp" } }) } as NodeJS.ProcessEnv,
    );
    assert.deepEqual(listed.map((server) => [server.name, server.source]), [["fromEnv", "env"], ["fromConfig", "config"]]);
  }));
