// Update flow: the server exposes its version in /health, reads the release manifest for
// /update and lets a paired client trigger the update; failures stay visible and never pretend
// an update is available.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDir } from "../testing/toolkit.js";
import { UpdateManifestSchema } from "@kou/protocol";
import { DeviceStore } from "../gateway/push/devices.js";
import { EventQueue } from "../gateway/push/queue.js";
import { PushChannel, type PushOptions } from "../gateway/push/channel.js";
import { UpdateService } from "./service.js";
import { createDesktopBridgeUpdate } from "./desktop-bridge.js";
import { PRODUCT_VERSION } from "../version.js";

const TEST_KEYS = generateKeyPairSync("ed25519");
const TEST_PUBLIC_KEY = TEST_KEYS.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const FEED = "https://feed.test/kou-update.json";
const MANIFEST = {
  version: "99.0.0",
  notes: "Lightning refresh",
  server: { file: "kou-server-99.0.0.tar.gz", sha256: "a".repeat(64), size: 1234 },
};

function signed(manifest: Record<string, unknown>): string {
  const normalized = UpdateManifestSchema.parse(manifest);
  return JSON.stringify({ ...normalized, signature: sign(null, Buffer.from(JSON.stringify(normalized)), TEST_KEYS.privateKey).toString("base64") });
}

const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
const statusOf = async (base: string, token: string) =>
  (await (await fetch(`${base}/update`, { headers: auth(token) })).json()) as Record<string, unknown>;
const trigger = (base: string, token: string) => fetch(`${base}/update`, { method: "POST", headers: auth(token) });
const stateOf = async (res: Response) => [res.status, ((await res.json()) as { state: string }).state];

async function withRig(dir: string, update: PushOptions["update"], check: (r: { base: string; token: string }) => Promise<void>): Promise<void> {
  const channel = new PushChannel({
    port: 0, host: "127.0.0.1",
    devices: new DeviceStore(dir),
    queue: new EventQueue(join(dir, "queue.json")),
    printPairing: false, openTunnel: false,
    ...(update !== undefined ? { update } : {}),
  });
  await channel.listen();
  const base = `http://127.0.0.1:${channel.port}`;
  try {
    const paired = await fetch(`${base}/pair`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: channel.store.newPairCode(), name: "Pixel 8" }),
    });
    await check({ base, token: ((await paired.json()) as { token: string }).token });
  } finally {
    channel.stop();
  }
}

describe("update flow", () => {
  it("reports the version, caches the manifest and applies the update once", async () => {
    await withDir("kou-update-flow-", async (dir) => {
      let fetches = 0;
      let applied = 0;
      const service = new UpdateService({
        current: "1.0.0", feedUrl: FEED, updatePublicKey: TEST_PUBLIC_KEY,
        fetchImpl: async () => {
          fetches += 1;
          return new Response(signed(MANIFEST), { status: 200 });
        },
        apply: () => {
          applied += 1;
        },
      });
      await withRig(dir, { status: (force) => service.status(force === true), apply: () => service.apply() }, async (r) => {
        const health = (await (await fetch(`${r.base}/health`)).json()) as { ok: boolean; version: string };
        assert.deepEqual([health.ok, health.version], [true, PRODUCT_VERSION]);
        assert.equal((await fetch(`${r.base}/update`)).status, 401);
        const first = await statusOf(r.base, r.token);
        assert.deepEqual([first["current"], first["latest"], first["available"], first["canUpdate"], first["notes"], fetches], ["1.0.0", "99.0.0", true, true, "Lightning refresh", 1]);
        await statusOf(r.base, r.token);
        assert.equal(fetches, 1, "a second read inside the cache window does not hit the feed");
        assert.deepEqual([...(await stateOf(await trigger(r.base, r.token))), applied], [202, "applying", 1]);
        assert.deepEqual([(await trigger(r.base, r.token)).status, applied], [202, 1], "a repeated trigger while applying does not apply twice");
      });
    });
  });

  it("reports feed failures and refuses to apply when nothing is available", async () => {
    await withDir("kou-update-fail-", async (dir) => {
      const unreachable = new UpdateService({
        current: "1.0.0", feedUrl: FEED,
        fetchImpl: async () => {
          throw new Error("network down");
        },
        apply: () => {},
      });
      await withRig(dir, { status: (force) => unreachable.status(force === true), apply: () => unreachable.apply() }, async (r) => {
        const status = await statusOf(r.base, r.token);
        assert.deepEqual([status["available"], status["canUpdate"], status["latest"]], [false, false, null]);
        assert.match(String(status["error"]), /network down/);
        assert.equal((await trigger(r.base, r.token)).status, 409);
      });
      const current = new UpdateService({
        current: "99.0.0", feedUrl: FEED, updatePublicKey: TEST_PUBLIC_KEY,
        fetchImpl: async () => new Response(signed(MANIFEST), { status: 200 }),
      });
      await withRig(dir, { status: (force) => current.status(force === true), apply: () => current.apply() }, async (r) => {
        const status = await statusOf(r.base, r.token);
        assert.deepEqual([status["available"], status["canUpdate"]], [false, false]);
        assert.equal((await trigger(r.base, r.token)).status, 409);
      });
    });
  });

  it("relays a desktop host status and request through the server", async () => {
    await withDir("kou-update-bridge-", async (dir) => {
      mkdirSync(join(dir, "update"), { recursive: true });
      writeFileSync(join(dir, "update", "status.json"), JSON.stringify({ current: "1.0.0", latest: "99.0.0", available: true, canUpdate: true, state: "ready" }));
      const bridge = createDesktopBridgeUpdate(dir);
      await withRig(dir, { status: (force) => bridge.status(force === true), apply: () => bridge.apply() }, async (r) => {
        const status = await statusOf(r.base, r.token);
        assert.deepEqual([status["available"], status["state"]], [true, "ready"]);
        assert.deepEqual(await stateOf(await trigger(r.base, r.token)), [202, "applying"]);
        assert.ok(existsSync(join(dir, "update", "request.json")));
      });
    });
  });

  it("answers with a minimal status when updates are not wired", async () => {
    await withDir("kou-update-unwired-", async (dir) => {
      await withRig(dir, undefined, async (r) => {
        const status = await statusOf(r.base, r.token);
        assert.deepEqual([status["current"], status["available"], status["canUpdate"]], [PRODUCT_VERSION, false, false]);
        assert.equal((await trigger(r.base, r.token)).status, 501);
      });
    });
  });
});
