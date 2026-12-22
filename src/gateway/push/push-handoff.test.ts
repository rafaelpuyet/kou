import { it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { withDir } from "../../testing/toolkit.js";
import { EventQueue } from "./queue.js";
import { PushChannel } from "./channel.js";
import { BrowserHandoffHub } from "../../tools/browser/browser-handoff.js";
import type { BrowserSession } from "../../tools/browser/browser.js";

it("publishes a browser handoff in the chat that asked and closes it there", async () => {
  await withDir("kou-push-handoff-", async (dir) => {
    const resolved: Array<string | undefined> = [];
    const channel = new PushChannel({
      queue: new EventQueue(join(dir, "queue.json")),
      printPairing: false,
      resolveSession: (id) => {
        resolved.push(id);
        return id === undefined || id === "" ? "kou" : id;
      },
    });
    const hub = new BrowserHandoffHub({} as unknown as BrowserSession);
    channel.configureBrowserHandoff(hub);
    const pending = hub.request("Link WhatsApp with the QR", "sa15-chat");
    const opened = channel.events.since(0).find((event) => event.kind === "handoff");
    assert.deepEqual([opened?.kind, opened?.sessionId], ["handoff", "sa15-chat"]);
    hub.cancelActive();
    assert.deepEqual(await pending, { status: "cancelled" });
    const closed = channel.events.since(0).find((event) => event.kind === "handoff-done");
    assert.deepEqual([closed?.kind, closed?.sessionId], ["handoff-done", "sa15-chat"]);
    assert.deepEqual(resolved, ["sa15-chat", "sa15-chat"], "both events resolve the asking session");
  });
});
