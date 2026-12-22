import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { withDir } from "../testing/toolkit.js";
import { mcpFileConfigs, mcpServerConfigs, mergeMcpConfigs } from "./config.js";

it("reads mcp.json in both shapes, ignores a malformed file and lets the edited manifest win", () =>
  withDir("kou-mcp-config-", async (dir) => {
    const file = join(dir, "mcp.json");
    assert.deepEqual(mcpFileConfigs(dir), []);
    await writeFile(file, "{ not json");
    assert.deepEqual(mcpFileConfigs(dir), []);

    await writeFile(file, JSON.stringify({
      mcpServers: {
        local: { command: "node", args: ["mcp-servers/local/index.js"] },
        remote: "https://mcp.example/sse",
      },
    }));
    assert.deepEqual(
      mcpFileConfigs(dir).map((server) => [server.name, server.transport]),
      [["local", "stdio"], ["remote", "http"]],
    );
    await writeFile(file, JSON.stringify({ servers: { flat: { command: "node", args: ["x.js"] } } }));
    assert.deepEqual(mcpFileConfigs(dir).map((server) => server.name), ["flat"]);

    await writeFile(file, JSON.stringify({
      mcpServers: { local: { command: "node", args: ["new.js"] }, remote: { url: "https://mcp.example/sse" } },
    }));
    const merged = mergeMcpConfigs(
      mcpServerConfigs({ mcp: { local: { command: "node", args: ["old.js"] } } }),
      mcpFileConfigs(dir),
    );
    assert.equal(merged.find((server) => server.name === "local")?.args?.[0], "new.js");
    assert.equal(merged.length, 2);
  }));
