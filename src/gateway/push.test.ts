import { describe, it } from "node:test";
import { sign } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { join } from "node:path";
import { WebSocket } from "ws";
import { until, withDir } from "../testing/toolkit.js";
import { PushChannel } from "./push/channel.js";
import { createChannels } from "./index.js";
import { PRODUCT_VERSION } from "../version.js";
import { MIN_ANDROID_VERSION_CODE } from "../update/compat.js";
import { auth, deviceKey, post, rig } from "./push-test-helpers.js";

describe("push channel", () => {
  it("keeps remote access off until it is enabled and pairs through the enabled address", async () => {
    await withDir("kou-push-remote-", async (dir) => {
      const hosted = "https://instance.example.test";
      const lan = "http://kou.local:8788";
      for (const [push, expected] of [[{ openTunnel: true }, hosted], [{ publicUrl: lan }, lan], [{}, null]] as const) {
        let tunnel: AbortSignal | undefined;
        let advertised = false;
        const [channel] = createChannels(["push"], {
          raw: { gateway: { push } },
          push: {
            dataDir: dir, host: "127.0.0.1", port: 0, printPairing: false,
            runTunnel: async (dataDir, port, signal, ready) => {
              assert.equal(dataDir, dir);
              assert.equal(port, (channel as PushChannel).port);
              tunnel = signal;
              ready(hosted);
              advertised = true;
              await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
            },
          },
        });
        assert.ok(channel instanceof PushChannel);
        try {
          const base = `http://127.0.0.1:${await channel.listen()}`;
          channel.receive(async () => {});
          if (expected === hosted) await until(() => advertised);
          const pair = await post(base, "/pair", { code: channel.store.newPairCode() });
          assert.equal(pair.status, 200);
          const { server, token } = await pair.json() as { server: string | null; token: string };
          assert.equal(server, expected);
          assert.equal((await fetch(`${base}/history`, { headers: auth(token) })).status, 200);
          assert.equal(tunnel !== undefined, expected === hosted);
        } finally {
          channel.stop();
        }
        if (tunnel !== undefined) assert.ok(tunnel.aborted);
      }
    });
  });
  it("survives malformed upgrades from strangers and frees the call of a phone that vanished", async (t) => {
    await withDir("kou-push-upgrade-", async (dir) => {
      const r = await rig(dir);
      r.channel.configureCall({ turn: async () => "", speak: async () => new Uint8Array() });
      try {
        for (const path of ["//", "/unknown"]) {
          const socket = connect(r.channel.port, "127.0.0.1");
          socket.on("error", () => undefined);
          socket.resume();
          await once(socket, "connect");
          socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
          await once(socket, "close");
        }
        t.mock.timers.enable({ apis: ["setInterval"] });
        const open = async (autoPong: boolean) => {
          const ws = new WebSocket(`ws://127.0.0.1:${r.channel.port}/call/live`, { headers: auth(r.token), autoPong });
          await once(ws, "open");
          return ws;
        };
        const busy = async () => (await (await fetch(`${r.base}/call/status`, { headers: auth(r.token) })).json() as { busy: boolean }).busy;
        const healthy = await open(true);
        for (let i = 0; i < 3; i++) {
          const pinged = once(healthy, "ping");
          t.mock.timers.tick(15_000);
          await pinged;
          await busy();
        }
        assert.equal(await busy(), true, "a phone that answers keeps its call");
        healthy.close();
        while (await busy());
        const gone = await open(false);
        const dropped = once(gone, "close");
        t.mock.timers.tick(30_000);
        await dropped;
        while (await busy());
      } finally {
        r.close();
      }
    });
  });
  it("keeps public health minimal and limits pairing without cutting off paired phones", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    await withDir("kou-push-pair-limit-", async (dir) => {
      const r = await rig(dir);
      try {
        const health = (await (await fetch(`${r.base}/health`)).json()) as Record<string, unknown>;
        assert.deepEqual(health, {
          ok: true,
          version: PRODUCT_VERSION,
          minAndroidVersionCode: MIN_ANDROID_VERSION_CODE,
          instanceId: health.instanceId,
        });
        assert.match(
          String(health.instanceId),
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
        const payload = { code: r.channel.store.newPairCode() };
        for (let attempt = 0; attempt < 19; attempt++) {
          const response = await post(r.base, "/pair", { code: "invalid" });
          assert.equal(response.status, 401);
          await response.json();
        }
        const limited = await post(r.base, "/pair", payload);
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get("retry-after"), "60");
        assert.equal((await fetch(`${r.base}/history`, { headers: auth(r.token) })).status, 200);
        t.mock.timers.tick(60_000);
        assert.equal((await post(r.base, "/pair", payload)).status, 200);
      } finally {
        r.close();
      }
    });
  });
  it("pairs a phone with a one-use code and answers nothing without its token", async () => {
    await withDir("kou-push-pair-", async (dir) => {
      const r = await rig(dir);
      const unauth = await fetch(`${r.base}/pending?since=0`);
      assert.equal(unauth.status, 401, "no token, no events");

      const replay = await post(r.base, "/pair", { code: "AAAAAAAA", name: "otro" });
      assert.equal(replay.status, 401, "a code that was never issued does not pair");

      const withToken = await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) });
      assert.equal(withToken.status, 200, "the token it got is enough");
      r.close();
    });
  });
  it("keeps a stable server identity and refuses to link the same phone twice", async () => {
    await withDir("kou-push-identity-", async (dir) => {
      const open = async (dataDir: string) => {
        const channel = new PushChannel({
          port: 0,
          host: "127.0.0.1",
          dataDir,
          printPairing: false,
        });
        await channel.listen();
        return { channel, base: `http://127.0.0.1:${channel.port}` };
      };
      const health = async (base: string): Promise<string> =>
        ((await (await fetch(`${base}/health`)).json()) as { instanceId: string }).instanceId;

      const keyA = deviceKey();
      const keyB = deviceKey();
      const first = await open(dir);
      let second: Awaited<ReturnType<typeof open>> | undefined;
      try {
        const id = await health(first.base);
        assert.equal(await health(first.base), id, "health repeats the same identity");
        const res = await post(first.base, "/pair", {
          code: first.channel.store.newPairCode(),
          name: "Pixel 8",
          publicKey: keyA.raw,
        });
        assert.equal(res.status, 200);
        const paired = (await res.json()) as { token: string; instanceId: string };
        assert.equal(paired.instanceId, id, "pairing hands the same identity");

        const code = first.channel.store.newPairCode();
        const duplicate = await post(first.base, "/pair", {
          code,
          name: "Pixel 8",
          publicKey: keyA.raw,
        });
        assert.equal(duplicate.status, 409);
        assert.deepEqual(await duplicate.json(), {
          error: "This phone is already linked to this server",
          code: "already_linked",
        });
        const other = await post(first.base, "/pair", {
          code,
          name: "Pixel 9",
          publicKey: keyB.raw,
        });
        assert.equal(other.status, 200, "the refused attempt does not consume the code");

        const devices = (await (
          await fetch(`${first.base}/devices`, { headers: auth(paired.token) })
        ).json()) as { devices: Array<{ id: string; hasKey: boolean }> };
        const linked = devices.devices.find((d) => d.hasKey);
        assert.ok(linked !== undefined);
        assert.equal(
          (await post(first.base, "/devices/revoke", { id: linked.id }, paired.token)).status,
          200,
        );
        const again = await post(first.base, "/pair", {
          code: first.channel.store.newPairCode(),
          name: "Pixel 8",
          publicKey: keyA.raw,
        });
        assert.equal(again.status, 200, "revoking frees the key to pair again");
        const reauthorized = (await again.json()) as { token: string };

        first.channel.stop();
        second = await open(dir);
        assert.equal(await health(second.base), id, "the identity survives a restart");
        assert.equal(
          (await fetch(`${second.base}/devices`, { headers: auth(reauthorized.token) })).status,
          200,
          "the paired device survives a restart",
        );

        const elsewhere = await open(join(dir, "other"));
        try {
          assert.notEqual(await health(elsewhere.base), id, "another server has another identity");
        } finally {
          elsewhere.channel.stop();
        }
      } finally {
        first.channel.stop();
        second?.channel.stop();
      }
    });
  });
  it("requires the device signature for a card approval", async () => {
    await withDir("kou-push-signature-", async (dir) => {
      const key = deviceKey();
      const r = await rig(dir, { publicKey: key.raw, approvalTimeout: 4000 });
      const answer = r.channel.requestApproval(
        "owner",
        { tool: "vault", args: { action: "fill", type: "card", requiresDeviceSignature: true }, reason: "card" },
      );
      const pending = (await (
        await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })
      ).json()) as { events: Array<{ kind: string; requestId: string; challenge?: string }> };
      const approval = pending.events.find((event) => event.kind === "approval");
      assert.ok(approval?.challenge !== undefined, "the challenge reaches the phone");

      const without = await post(
        r.base,
        "/answer",
        { requestId: approval.requestId, side: "once" },
        r.token,
      );
      assert.equal(without.status, 403, "a click without a signature does not approve a card");

      const signature = sign(null, Buffer.from(approval.challenge, "utf8"), key.privateKey).toString("base64");
      const accepted = await post(
        r.base,
        "/answer",
        { requestId: approval.requestId, side: "once", signature },
        r.token,
      );
      assert.equal(accepted.status, 200);
      assert.equal(await answer, "once");
      r.close();
    });
  });
});
