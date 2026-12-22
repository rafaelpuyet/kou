import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "./cli.js";

describe("kou pair", () => {
  it("prints the current code, URL and QR from config or the persisted tunnel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-cli-pair-"));
    mkdirSync(join(dir, "push"), { recursive: true });
    const code = "ABCD2345";
    writeFileSync(
      join(dir, "push", "devices.json"),
      JSON.stringify({ devices: [], codes: [{ code, expiresAt: Date.now() + 60_000 }] }),
      "utf8",
    );

    const configured = await runCli(["pair"], dir, { publicUrl: "https://kou.example.test/" });
    assert.match(configured, new RegExp(`https://kou\\.example\\.test/pair\\?code=${code}`));
    assert.match(configured, new RegExp(`Code: ${code}`));
    assert.match(configured, /\u001b\[/);

    const preparing = await runCli(["pair"], dir, { openTunnel: true });
    assert.match(preparing, new RegExp(`Code: ${code}`));
    assert.match(preparing, /tunnel is enabled but its public URL is not ready yet/i);

    mkdirSync(join(dir, "push", "opentunnel", "default"), { recursive: true });
    writeFileSync(
      join(dir, "push", "opentunnel", "default", "tunnel.json"),
      JSON.stringify({ hostname: "tunnel.example.test" }),
      "utf8",
    );
    const tunneled = await runCli(["pair"], dir);
    assert.match(tunneled, new RegExp(`https://tunnel\\.example\\.test/pair\\?code=${code}`));
  });

  it("fails clearly when there is no current code or it expired", async () => {
    const missingDir = mkdtempSync(join(tmpdir(), "kou-cli-pair-missing-"));
    await assert.rejects(() => runCli(["pair"], missingDir), /No current pairing code/);
    const expiredDir = mkdtempSync(join(tmpdir(), "kou-cli-pair-expired-"));
    mkdirSync(join(expiredDir, "push"), { recursive: true });
    writeFileSync(
      join(expiredDir, "push", "devices.json"),
      JSON.stringify({ devices: [], codes: [{ code: "ABCD2345", expiresAt: Date.now() - 1_000 }] }),
      "utf8",
    );
    await assert.rejects(() => runCli(["pair"], expiredDir), /No current pairing code/);
  });
});

describe("kou mcp", () => {
  it("adds, lists and removes local and remote servers from the manifest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-cli-"));
    assert.match(await runCli(["mcp", "add", "whatsapp", "--command", "node", "--args", "/app/server.js"], dir), /saved/);
    const saved = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.deepEqual(saved.mcpServers["whatsapp"], { command: "node", args: ["/app/server.js"] });
    assert.match(await runCli(["mcp", "list"], dir), /whatsapp — stdio: node \/app\/server\.js/);
    assert.match(await runCli(["mcp", "add", "remote", "--url", "https://example.test/mcp"], dir), /kou mcp restart/);
    assert.match(await runCli(["mcp", "list"], dir), /remote — http: https:\/\/example\.test\/mcp/);
    assert.match(await runCli(["mcp", "remove", "whatsapp"], dir), /removed/);
    assert.doesNotMatch(await runCli(["mcp", "list"], dir), /whatsapp/);
  });

  it("writes the marker that reloads MCP in the live process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-cli-reload-"));
    assert.match(await runCli(["mcp", "restart"], dir), /reloading/);
    assert.equal(existsSync(join(dir, "mcp.reload")), true);
  });

  it("refuses to overwrite a corrupt manifest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-cli-corrupt-"));
    writeFileSync(join(dir, "mcp.json"), "{ not json", "utf8");
    await assert.rejects(
      () => runCli(["mcp", "add", "x", "--url", "https://example.test/mcp"], dir),
      /not valid JSON/,
    );
    assert.equal(readFileSync(join(dir, "mcp.json"), "utf8"), "{ not json");
  });
});

describe("kou devices", () => {
  it("lists paired devices and revokes one through the local host token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-cli-devices-"));
    mkdirSync(join(dir, "push"), { recursive: true });
    const devices = [
      { id: "aaaa11", name: "Desktop", tokenHash: "x", publicKey: null, createdAt: 1_700_000_000_000, lastSeen: null, revokedAt: null },
      { id: "bbbb22", name: "Phone", tokenHash: "y", publicKey: null, createdAt: 1_700_000_000_000, lastSeen: 1_700_000_100_000, revokedAt: 1_700_000_200_000 },
    ];
    writeFileSync(join(dir, "push", "devices.json"), JSON.stringify({ devices, codes: [] }), "utf8");
    const listed = await runCli(["devices", "list"], dir);
    assert.match(listed, /aaaa11\s+Desktop\s+active/);
    assert.match(listed, /bbbb22\s+Phone\s+revoked/);

    writeFileSync(join(dir, "push", "host-admin.token"), "host-secret\n", "utf8");
    let seenPath = "";
    let seenToken = "";
    let seenBody: unknown;
    const server = createServer((req, res) => {
      seenPath = req.url ?? "";
      seenToken = String(req.headers["x-kou-host-token"] ?? "");
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        seenBody = JSON.parse(raw);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const output = await runCli(["devices", "revoke", "aaaa11"], dir, { port });
      assert.match(output, /Device aaaa11 revoked/);
      assert.equal(seenPath, "/devices/revoke");
      assert.equal(seenToken, "host-secret");
      assert.deepEqual(seenBody, { id: "aaaa11" });
      const requests: string[] = [];
      const fetchImpl: typeof fetch = async (url, init) => {
        requests.push(init?.method + " " + String(url));
        assert.equal(new Headers(init?.headers).get("x-kou-host-token"), "host-secret");
        return Response.json({ state: "idle" });
      };
      await runCli(["update", "--check"], dir, { port, fetchImpl });
      await runCli(["update"], dir, { port, fetchImpl });
      assert.deepEqual(requests, [`GET http://127.0.0.1:${port}/update?refresh=1`, `POST http://127.0.0.1:${port}/update`]);
    } finally {
      server.close();
    }
  });

  it("fails clearly without a running server token or when the server rejects the revoke", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-cli-devices-missing-"));
    await assert.rejects(() => runCli(["devices", "revoke", "aaaa11"], dir), /local server is not running/i);
    mkdirSync(join(dir, "push"), { recursive: true });
    writeFileSync(join(dir, "push", "host-admin.token"), "host-secret\n", "utf8");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "Only the server host can revoke another device" }), { status: 403 });
    await assert.rejects(
      () => runCli(["devices", "revoke", "aaaa11"], dir, { fetchImpl }),
      /Only the server host can revoke another device/,
    );
  });
});
