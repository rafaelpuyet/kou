import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

it("keeps the choice made by hand across restarts, whatever the configured default says", () =>
  withDir("kou-push-tunnel-choice-", async (dir) => {
    const file = join(dir, "push", "remote-access.json");
    let failing = false;
    let boots = 0;
    const boot = async (openTunnel: boolean, publicUrl?: string) => {
      let runs = 0;
      // Each boot pairs its own phone, outside the shared registry and its device limit.
      const r = await rig(join(dir, `phones-${boots++}`), {
        dataDir: dir, openTunnel, publicUrl,
        runTunnel: async (_dataDir, _port, signal) => {
          runs += 1;
          if (failing) throw new Error("simulated connection failure");
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      });
      r.channel.receive(async () => {});
      await until(() => r.channel.store.currentCode() !== null);
      const { enabled } = await (await fetch(`${r.base}/tunnel`, { headers: auth(r.token) })).json() as { enabled: boolean };
      return { ...r, state: [enabled, runs] };
    };
    const restart = async (openTunnel: boolean, publicUrl?: string) => {
      const r = await boot(openTunnel, publicUrl);
      r.close();
      return r.state;
    };
    const choose = async (enabled: boolean) => {
      const r = await boot(!enabled);
      assert.equal((await post(r.base, "/tunnel", { enabled }, r.token)).status, 200);
      r.close();
    };

    assert.deepEqual([await restart(true), await restart(false)], [[true, 1], [false, 0]], "the default applies until someone chooses");
    await choose(true);
    failing = true;
    assert.deepEqual(await restart(false), [true, 1]);
    failing = false;
    assert.deepEqual(await restart(false), [true, 1], "neither a stop nor a failed connection changes the choice");
    assert.deepEqual(await restart(false, "http://kou.local:8788"), [false, 0]);
    await choose(false);
    assert.deepEqual(await restart(true), [false, 0]);

    writeFileSync(file, "{broken");
    assert.deepEqual(await restart(true), [false, 0], "an unreadable choice never opens the tunnel");
    await choose(true);
    assert.equal(readFileSync(`${file}.invalid.bak`, "utf8"), "{broken");
    assert.deepEqual(await restart(false), [true, 1]);
  }));
