import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withDir } from "../../testing/toolkit.js";
import {
  listMcpServers,
  removeMcpServer,
  setMcpServerAccess,
  upsertMcpServer,
} from "../../mcp/manifest.js";
import { auth, post, rig } from "../push-test-helpers.js";

it("administers MCP servers over HTTP with bearer auth, redaction and reloads", () =>
  withDir("kou-push-mcp-", async (dir) => {
    const unwired = await rig(dir);
    try {
      assert.equal(
        (await fetch(`${unwired.base}/mcp`, { headers: auth(unwired.token) })).status,
        404,
      );
      assert.equal(
        (await post(unwired.base, "/mcp", { name: "x", url: "https://x.example" }, unwired.token))
          .status,
        404,
      );
    } finally {
      unwired.close();
    }

    const reloads: number[] = [];
    const r = await rig(dir, {
      dataDir: dir,
      mcp: {
        list: () =>
          listMcpServers(
            dir,
            {},
            [{ name: "local", active: true, tools: ["search"] }],
            {} as NodeJS.ProcessEnv,
          ),
        add: async (input) => {
          upsertMcpServer(dir, input);
          reloads.push(Date.now());
        },
        remove: async (name) => {
          removeMcpServer(dir, name);
          reloads.push(Date.now());
        },
        setAccess: async (name, access) => {
          setMcpServerAccess(dir, name, access);
          reloads.push(Date.now());
        },
        reload: async () => {
          reloads.push(Date.now());
        },
      },
    });
    try {
      for (const [method, path] of [
        ["GET", "/mcp"],
        ["POST", "/mcp"],
        ["DELETE", "/mcp"],
        ["POST", "/mcp/access"],
        ["POST", "/mcp/reload"],
      ] as const) {
        const response = await fetch(`${r.base}${path}`, {
          method,
          ...(method === "GET"
            ? {}
            : { headers: { "content-type": "application/json" }, body: "{}" }),
        });
        assert.equal(response.status, 401, `${method} ${path} requires the bearer token`);
      }

      const added = await post(
        r.base,
        "/mcp",
        {
          name: "remote",
          url: "https://mcp.example/sse",
          headers: { Authorization: "Bearer relay-secret" },
        },
        r.token,
      );
      assert.equal(added.status, 200);
      assert.deepEqual(await added.json(), { ok: true });
      assert.equal(reloads.length, 1);
      const file = join(dir, "mcp.json");
      assert.match(readFileSync(file, "utf8"), /relay-secret/);

      const local = await post(
        r.base,
        "/mcp",
        {
          name: "local",
          command: "node",
          args: ["server.js"],
          env: { API_TOKEN: "env-secret" },
        },
        r.token,
      );
      assert.equal(local.status, 200);
      assert.equal(reloads.length, 2);

      const listed = await fetch(`${r.base}/mcp`, { headers: auth(r.token) });
      assert.equal(listed.status, 200);
      const body = (await listed.json()) as { servers: Array<Record<string, unknown>> };
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes("relay-secret"), false);
      assert.equal(serialized.includes("env-secret"), false);
      assert.equal(serialized.includes("Authorization"), false);
      assert.equal(serialized.includes("API_TOKEN"), false);
      const remote = body.servers.find((server) => server["name"] === "remote");
      const localEntry = body.servers.find((server) => server["name"] === "local");
      assert.equal(remote?.["hasHeaders"], true);
      assert.equal(remote?.["hasEnv"], false);
      assert.equal(localEntry?.["hasEnv"], true);
      assert.equal(localEntry?.["active"], true);
      assert.deepEqual(localEntry?.["tools"], ["search"]);

      // Updating keeps omitted headers.
      assert.equal(
        (
          await post(
            r.base,
            "/mcp",
            { name: "remote", url: "https://mcp.example/v2" },
            r.token,
          )
        ).status,
        200,
      );
      let saved = JSON.parse(readFileSync(file, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      assert.deepEqual(saved.mcpServers["remote"]?.["headers"], {
        Authorization: "Bearer relay-secret",
      });
      assert.equal(saved.mcpServers["remote"]?.["url"], "https://mcp.example/v2");

      const beforeInvalid = reloads.length;
      for (const bad of [
        { name: "bad name", url: "https://x.example" },
        { name: "x", url: "http://remote.example/mcp" },
        { name: "x", command: "" },
      ]) {
        const response = await post(r.base, "/mcp", bad, r.token);
        assert.equal(response.status, 400);
        const error = (await response.json()) as { error: string };
        assert.ok(error.error.length > 0);
      }
      assert.equal(reloads.length, beforeInvalid, "invalid input does not reload");

      assert.equal(
        (
          await post(
            r.base,
            "/mcp/access",
            { name: "local", kouAccess: { readOnly: true, tools: { search: "deny" } } },
            r.token,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await post(
            r.base,
            "/mcp/access",
            { name: "local", kouAccess: { ask: true, tools: { write: "ask" } } },
            r.token,
          )
        ).status,
        200,
      );
      saved = JSON.parse(readFileSync(file, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      assert.deepEqual(saved.mcpServers["local"]?.["kouAccess"], {
        readOnly: true,
        ask: true,
        tools: { search: "deny", write: "ask" },
      });
      assert.equal(
        (
          await post(
            r.base,
            "/mcp/access",
            { name: "local", kouAccess: { tools: { x: "allow" } } },
            r.token,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await post(
            r.base,
            "/mcp/access",
            { name: "missing", kouAccess: { ask: true } },
            r.token,
          )
        ).status,
        404,
      );

      const reloaded = await post(r.base, "/mcp/reload", {}, r.token);
      assert.equal(reloaded.status, 200);
      const reloadedBody = (await reloaded.json()) as { servers: Array<{ name: string }> };
      assert.deepEqual(
        reloadedBody.servers.map((server) => server.name).sort(),
        ["local", "remote"],
      );

      const removed = await fetch(`${r.base}/mcp`, {
        method: "DELETE",
        headers: { ...auth(r.token), "content-type": "application/json" },
        body: JSON.stringify({ name: "remote" }),
      });
      assert.equal(removed.status, 200);
      const removedByQuery = await fetch(`${r.base}/mcp?name=local`, {
        method: "DELETE",
        headers: auth(r.token),
      });
      assert.equal(removedByQuery.status, 200);
      const empty = (await (
        await fetch(`${r.base}/mcp`, { headers: auth(r.token) })
      ).json()) as { servers: unknown[] };
      assert.deepEqual(empty.servers, []);
    } finally {
      r.close();
    }
  }));
