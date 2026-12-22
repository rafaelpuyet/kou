import { it } from "node:test";
import assert from "node:assert/strict";
import { until, withDir } from "../../testing/toolkit.js";
import { auth, post, rig } from "../push-test-helpers.js";
import { runOpenTunnel } from "./tunnel.js";

it("cancels the tunnel wait promptly when stopped before its client loads", async () => {
  await withDir("kou-push-tunnel-abort-", async (dir) => {
    const controller = new AbortController();
    const started = Date.now();
    const task = runOpenTunnel(dir, 8788, controller.signal, () => {
      assert.fail("an aborted tunnel must not report a public address");
    });
    controller.abort();
    await task;
    assert.ok(Date.now() - started < 1_000, "abort during the startup delay returns promptly");
  });
});

it("toggles the OpenTunnel address at runtime and clears it when disabled", async () => {
  await withDir("kou-push-tunnel-toggle-", async (dir) => {
    let signal: AbortSignal | undefined;
    let ready: ((url: string) => void) | undefined;
    const r = await rig(dir, {
      runTunnel: async (_dataDir, _port, tunnelSignal, onUrl) => {
        signal = tunnelSignal;
        ready = onUrl;
        await new Promise<void>((resolve) =>
          tunnelSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    });
    try {
      assert.equal((await fetch(`${r.base}/tunnel`)).status, 401);
      assert.equal((await post(r.base, "/tunnel", { enabled: true })).status, 401);
      assert.equal((await post(r.base, "/tunnel/code", {})).status, 401);

      const initial = (await (
        await fetch(`${r.base}/tunnel`, { headers: auth(r.token) })
      ).json()) as { available: boolean; enabled: boolean; url: string | null; code: string | null; expiresAt: number | null };
      assert.deepEqual(initial, { available: true, enabled: false, url: null, code: null, expiresAt: null });

      const enabled = await post(r.base, "/tunnel", { enabled: true }, r.token);
      assert.equal(enabled.status, 200);
      const started = (await enabled.json()) as { enabled: boolean; url: string | null };
      assert.equal(started.enabled, true);
      assert.equal(started.url, null);
      assert.ok(signal !== undefined && ready !== undefined);
      assert.equal(signal.aborted, false);

      const hosted = "https://toggle.example.test";
      ready(hosted);
      const status = (await (
        await fetch(`${r.base}/tunnel`, { headers: auth(r.token) })
      ).json()) as { available: boolean; enabled: boolean; url: string | null; code: string | null; expiresAt: number | null };
      assert.equal(status.available, true);
      assert.equal(status.enabled, true);
      assert.equal(status.url, hosted);
      assert.ok(typeof status.code === "string" && status.code.length > 0);
      assert.ok(typeof status.expiresAt === "number" && status.expiresAt > Date.now());

      const disabled = await post(r.base, "/tunnel", { enabled: false }, r.token);
      assert.equal(disabled.status, 200);
      const stopped = (await disabled.json()) as { enabled: boolean; url: string | null; code: string | null };
      assert.equal(stopped.enabled, false);
      assert.equal(stopped.url, null);
      assert.ok(typeof stopped.code === "string" && stopped.code.length > 0);
      assert.ok(signal.aborted);
    } finally {
      r.close();
    }
  });
});
it("refuses to toggle the tunnel with a fixed public URL and rejects invalid patches", async () => {
  await withDir("kou-push-tunnel-fixed-", async (dir) => {
    const r = await rig(dir, { publicUrl: "http://kou.local:8788" });
    try {
      const status = (await (
        await fetch(`${r.base}/tunnel`, { headers: auth(r.token) })
      ).json()) as { available: boolean; enabled: boolean; url: string | null };
      assert.deepEqual(status, {
        available: false,
        enabled: false,
        url: "http://kou.local:8788",
        code: null,
        expiresAt: null,
      });

      const refused = await post(r.base, "/tunnel", { enabled: true }, r.token);
      assert.equal(refused.status, 409);
      assert.match(((await refused.json()) as { error: string }).error, /public URL/i);
      assert.equal((await post(r.base, "/tunnel", {}, r.token)).status, 400);
      assert.equal((await post(r.base, "/tunnel", { enabled: "yes" }, r.token)).status, 400);
    } finally {
      r.close();
    }
  });
});
it("starts the tunnel on boot when openTunnel is set and can disable it afterwards", async () => {
  await withDir("kou-push-tunnel-boot-", async (dir) => {
    let signal: AbortSignal | undefined;
    let ready: ((url: string) => void) | undefined;
    const r = await rig(dir, {
      openTunnel: true,
      runTunnel: async (_dataDir, _port, tunnelSignal, onUrl) => {
        signal = tunnelSignal;
        ready = onUrl;
        await new Promise<void>((resolve) =>
          tunnelSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    });
    try {
      r.channel.receive(async () => {});
      await until(() => signal !== undefined && ready !== undefined);
      assert.ok(signal !== undefined && ready !== undefined);
      const before = (await (
        await fetch(`${r.base}/tunnel`, { headers: auth(r.token) })
      ).json()) as { enabled: boolean; url: string | null; code: string | null };
      assert.equal(before.enabled, true);
      assert.equal(before.url, null);
      assert.ok(typeof before.code === "string" && before.code.length > 0);

      ready("https://boot.example.test");
      const live = (await (
        await fetch(`${r.base}/tunnel`, { headers: auth(r.token) })
      ).json()) as { enabled: boolean; url: string | null };
      assert.equal(live.enabled, true);
      assert.equal(live.url, "https://boot.example.test");

      const disabled = await post(r.base, "/tunnel", { enabled: false }, r.token);
      assert.equal(disabled.status, 200);
      const stopped = (await disabled.json()) as { enabled: boolean; url: string | null };
      assert.equal(stopped.enabled, false);
      assert.equal(stopped.url, null);
      assert.ok(signal.aborted);
    } finally {
      r.close();
    }
  });
});
