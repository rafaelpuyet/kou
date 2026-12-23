import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withDir } from "../../testing/toolkit.js";
import { appendUsage, localDay, summarizeUsage } from "../../usage/ledger.js";
import { auth, post, rig } from "../push-test-helpers.js";

describe("paired devices", () => {
  it("serves aggregated local usage authenticated with the expected shape and validates days", async () => {
    await withDir("kou-push-usage-", async (dir) => {
      const day = localDay();
      const at = new Date().toISOString();
      const baseEntry = {
        at,
        day,
        origin: "chat" as const,
        provider: "acme",
        model: "m1",
        outcome: "ok" as const,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      appendUsage(dir, { ...baseEntry, sessionId: "s1", inputTokens: 100, outputTokens: 20 });
      appendUsage(dir, { ...baseEntry, origin: "routine", routineName: "daily", outcome: "error", errorClass: "rate_limit", inputTokens: 0 });
      appendUsage(dir, { ...baseEntry, origin: "system", sessionId: undefined, provider: "other", model: "n1", inputTokens: 5 });
      const r = await rig(dir, {
        dataDir: dir,
        usage: (days) =>
          summarizeUsage(dir, days, {
            sessionNames: new Map([["s1", "Work"]]),
          }),
      });
      try {
        const unauthorized = await fetch(`${r.base}/usage`);
        assert.equal(unauthorized.status, 401);
        const invalid = await fetch(`${r.base}/usage?days=5`, { headers: auth(r.token) });
        assert.equal(invalid.status, 400);
        const shape = (await (
          await fetch(`${r.base}/usage?days=7`, { headers: auth(r.token) })
        ).json()) as Record<string, unknown>;
        const today = new Date();
        assert.equal(
          shape["from"],
          localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6)),
        );
        assert.equal(shape["to"], day);
        assert.deepEqual(shape["totals"], {
          requests: 3,
          ok: 2,
          failed: 1,
          inputTokens: 105,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        });
        assert.equal((shape["byDay"] as Array<{ day: string }>)[0]?.day, day);
        assert.equal((shape["byProviderModel"] as Array<{ provider: string }>).length, 2);
        assert.deepEqual(
          (shape["byRoutine"] as Array<{ name: string; requests: number }>).map((row) => [row.name, row.requests]),
          [["daily", 1]],
        );
        assert.deepEqual(
          (shape["bySession"] as Array<{ sessionId: string; name: string }>).map((row) => [row.sessionId, row.name]),
          [["s1", "Work"]],
        );
        const all = (await (
          await fetch(`${r.base}/usage`, { headers: auth(r.token) })
        ).json()) as { from: string | null; totals: { requests: number } };
        assert.equal(all.from, null);
        assert.equal(all.totals.requests, 3);
      } finally {
        r.close();
      }
    });
  });
  it("lists devices with selfId; a device only revokes itself and the server host revokes any", async () => {
    await withDir("kou-device-policy-", async (dir) => {
      const r = await rig(dir, { dataDir: dir });
      try {
        const code = r.channel.store.newPairCode();
        const second = (await (await post(r.base, "/pair", { code, name: "Phone 2" })).json()) as {
          token: string;
          device: { id: string };
        };

        const listed = (await (await fetch(`${r.base}/devices`, { headers: auth(r.token) })).json()) as {
          devices: Array<{ id: string; name: string }>;
          selfId: string;
        };
        assert.equal(listed.devices.length, 2);
        assert.ok(listed.devices.some((device) => device.id === listed.selfId));
        assert.notEqual(listed.selfId, second.device.id);

        const denied = await post(r.base, "/devices/revoke", { id: second.device.id }, r.token);
        assert.equal(denied.status, 403);
        assert.match(((await denied.json()) as { error: string }).error, /only the server host/i);
        assert.equal(
          (await fetch(`${r.base}/devices`, { headers: auth(second.token) })).status,
          200,
          "the denied attempt does not revoke the other device",
        );

        const hostToken = readFileSync(join(dir, "push", "host-admin.token"), "utf8").trim();
        const wrongHost = await fetch(`${r.base}/devices/revoke`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-kou-host-token": "wrong" },
          body: JSON.stringify({ id: second.device.id }),
        });
        assert.equal(wrongHost.status, 403);

        for (const [path, headers] of [
          ["/devices/revoke", { "x-kou-host-token": hostToken }],
          ["/ticket", auth(r.token)],
        ] as const) {
          for (const body of ["{broken", "null", "{}"]) {
            const response = await fetch(`${r.base}${path}`, { method: "POST", headers, body });
            assert.equal(response.status, 400, `${path} ${body}`);
          }
        }
        const ticket = await post(r.base, "/ticket", { scope: "view-media" }, r.token);
        assert.equal(ticket.status, 200);

        const hostRevoked = await fetch(`${r.base}/devices/revoke`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-kou-host-token": hostToken },
          body: JSON.stringify({ id: second.device.id }),
        });
        assert.equal(hostRevoked.status, 200);
        assert.equal(
          (await fetch(`${r.base}/devices`, { headers: auth(second.token) })).status,
          401,
          "a revoked device stops authenticating at once",
        );

        const self = await post(r.base, "/devices/revoke", {}, r.token);
        assert.equal(self.status, 200);
        assert.equal(
          (await fetch(`${r.base}/devices`, { headers: auth(r.token) })).status,
          401,
          "a device can revoke itself",
        );
      } finally {
        r.close();
      }
    });
  });
});
