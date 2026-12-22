import { it } from "node:test";
import assert from "node:assert/strict";
import { until, withDir } from "../../testing/toolkit.js";
import { Gateway } from "../index.js";
import { auth, post, rig } from "../push-test-helpers.js";

it("a failed turn arrives as a notice, not as an answer", async () => {
  await withDir("kou-push-notice-", async (dir) => {
    const r = await rig(dir);
    await r.channel.send({ user: "owner", channel: "push", text: "the model service failed", notice: true });

    const body = (await (await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) })).json()) as {
      events: Array<{ kind: string; text?: string }>;
    };
    assert.deepEqual([body.events[0]?.kind, body.events[0]?.text], ["notice", "the model service failed"]);
    r.close();
  });
});
it("retries clearing the requested error and refuses a mismatched errorId", () =>
  withDir("kou-push-retry-error-", async (dir) => {
    const r = await rig(dir);
    const seen: string[] = [];
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async (text) => {
        seen.push(text);
        if (seen.length <= 2) throw new Error("provider unavailable");
        return "";
      },
    });
    try {
      r.channel.receive(async (incoming) => {
        await gateway.incoming(incoming);
      });
      assert.equal((await post(r.base, "/message", { text: "one" }, r.token)).status, 202);
      await until(() => r.channel.events.since(0).some((event) => event.kind === "error"));
      assert.equal((await post(r.base, "/message", { text: "two" }, r.token)).status, 202);
      await until(
        () => r.channel.events.since(0).filter((event) => event.kind === "error").length === 2,
      );
      const events = r.channel.events.since(0);
      const users = events.filter((event) => event.kind === "user");
      const errors = events.filter((event) => event.kind === "error");
      const firstUser = users[0];
      const secondUser = users[1];
      const firstError = errors[0];
      const secondError = errors[1];
      assert.ok(firstUser && secondUser && firstError && secondError);

      assert.equal(
        (
          await post(
            r.base,
            "/retry",
            { userMessageId: firstUser.id, errorId: firstError.id },
            r.token,
          )
        ).status,
        202,
      );
      await until(() => seen.length >= 3);
      await gateway.drain();
      let retries = r.channel.events.since(0).filter((event) => event.kind === "retry");
      assert.equal(retries.at(-1)?.errorId, firstError.id);
      let history = (await (
        await fetch(`${r.base}/history`, { headers: auth(r.token) })
      ).json()) as { messages: Array<{ id: number; kind: string }> };
      assert.deepEqual(
        history.messages.filter((message) => message.kind === "error").map((message) => message.id),
        [secondError.id],
        "only the requested error is hidden",
      );

      assert.equal(
        (
          await post(
            r.base,
            "/retry",
            { userMessageId: secondUser.id, errorId: firstError.id },
            r.token,
          )
        ).status,
        400,
      );
      assert.equal(seen.length, 3);
      assert.equal((await post(r.base, "/retry", { userMessageId: secondUser.id }, r.token)).status, 202);
      await until(() => seen.length >= 4);
      await gateway.drain();
      retries = r.channel.events.since(0).filter((event) => event.kind === "retry");
      assert.equal(retries.at(-1)?.errorId, secondError.id, "an omitted errorId is inferred");
      history = (await (
        await fetch(`${r.base}/history`, { headers: auth(r.token) })
      ).json()) as { messages: Array<{ id: number; kind: string }> };
      assert.equal(history.messages.some((message) => message.kind === "error"), false);
    } finally {
      gateway.close();
      await gateway.drain();
      r.close();
    }
  }));
