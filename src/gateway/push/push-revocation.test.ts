import { it } from "node:test";
import assert from "node:assert/strict";
import { withDir } from "../../testing/toolkit.js";
import { auth, enableNotifications, post, relayStub, rig } from "../push-test-helpers.js";

it("a revoked device is cut off on its next request", async () => {
  await withDir("kou-push-revoke-", async (dir) => {
    const r = await rig(dir);
    const list = (await (await fetch(`${r.base}/devices`, { headers: auth(r.token) })).json()) as {
      devices: Array<{ id: string; name: string }>;
    };
    const device = list.devices[0];
    assert.equal(device?.name, "Pixel 8");

    const revoked = await post(r.base, "/devices/revoke", { id: device.id }, r.token);
    assert.equal(revoked.status, 200);
    const after = await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) });
    assert.equal(after.status, 401, "the token it already had stops working");
    r.close();
  });
});
it("revoking the caller's own device returns 200, cuts it off and stops waking it", () =>
  withDir("kou-push-self-revoke-", async (dir) => {
    const relay = await relayStub();
    const r = await rig(dir, { dataDir: dir, relayUrl: relay.url });
    try {
      const note = await enableNotifications(r, relay);
      const self = await post(r.base, "/devices/revoke", {}, r.token);
      assert.equal(self.status, 200);
      assert.deepEqual(await self.json(), { ok: true });
      const removal = relay.hits.find((hit) => hit.method === "DELETE");
      assert.ok(removal?.path.startsWith("/v1/instances/instance-1/devices/"));
      assert.equal(
        (await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })).status,
        401,
      );
      const wakesBefore = note.wakes().length;
      await r.channel.send({
        user: "owner",
        channel: "push",
        text: "nobody should receive it",
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(note.wakes().length, wakesBefore, "a revoked device is not woken again");
    } finally {
      r.close();
      relay.close();
    }
  }));
