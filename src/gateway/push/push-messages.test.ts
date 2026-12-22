import { it } from "node:test";
import assert from "node:assert/strict";
import { policyFor, runExecute, until, withDir } from "../../testing/toolkit.js";
import { Gateway } from "../index.js";
import { createSendMessageTool } from "../../tools/send-message.js";
import { auth, post, rig } from "../push-test-helpers.js";

it("persists replies through normal delivery and rejects absent or unknown targets", () =>
  withDir("kou-push-reply-", async (dir) => {
    const r = await rig(dir);
    const results: unknown[] = [];
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async (text, ctx) => {
        const id = text.match(/^\[msg:(\d+)\]/)?.[1];
        const send = createSendMessageTool({ dataDir: dir, policy: policyFor(dir) },
          { used: false, silent: false, bubbles: ctx.deliverBubbles });
        const input = text.endsWith("quote") ? { kind: "reply", replyTo: id, text: "Quoted" }
          : text.endsWith("ordinary") ? { kind: "message", replyTo: id, text: "Ordinary" }
          : text.endsWith("absent") ? { kind: "reply", text: "Never sent" }
          : { kind: "reply", replyTo: "99999", text: "Never sent" };
        results.push(await runExecute(send, input));
        return "";
      },
    });
    try {
      r.channel.receive(async (incoming) => { await gateway.incoming(incoming); });
      for (const [index, text] of ["quote", "ordinary", "absent", "unknown"].entries()) {
        assert.equal((await post(r.base, "/message", { text }, r.token)).status, 202);
        await until(() => results.length === index + 1);
        await gateway.drain();
      }
      const history = await fetch(`${r.base}/history`, { headers: auth(r.token) });
      const { messages } = await history.json() as { messages: Array<{ id: number; kind: string; text: string; replyTo?: number }> };
      const source = messages.find((m) => m.text === "quote");
      assert.ok(source);
      assert.deepEqual(messages.filter((m) => m.kind === "message").map((m) => [m.text, m.replyTo]),
        [["Quoted", source.id], ["Ordinary", undefined]]);
      assert.deepEqual(results.slice(0, 2), [{ delivered: true }, { delivered: true }]);
      assert.match(JSON.stringify(results.slice(2)), /replyTo.*rejected/);
    } finally {
      gateway.close();
      await gateway.drain();
      r.close();
    }
  }));
it("carries the replied message content to the agent and persists replyTo on user events", () =>
  withDir("kou-push-user-reply-", async (dir) => {
    const r = await rig(dir, { dataDir: dir, transcribe: async () => "hola audio" });
    const incoming: Array<{ text: string; replyTo?: number; replyContent?: string }> = [];
    try {
      r.channel.receive(async (event) => {
        incoming.push({
          text: event.text,
          ...(event.replyTo !== undefined ? { replyTo: event.replyTo } : {}),
          ...(event.replyContent !== undefined ? { replyContent: event.replyContent } : {}),
        });
      });
      await r.channel.send({ user: "owner", channel: "push", text: "respuesta de kou" });
      // Audio uploaded first, then quoted by a text reply.
      const audio = await fetch(`${r.base}/upload?name=voice.wav&caption=`, {
        method: "POST",
        headers: { ...auth(r.token), "content-type": "audio/wav" },
        body: new Uint8Array([1, 2, 3]),
      });
      assert.equal(audio.status, 202);
      await until(() => incoming.length === 1);
      const history = async () => (await (await fetch(`${r.base}/history`, { headers: auth(r.token) })).json()) as {
        messages: Array<{ id: number; kind: string; role: string; text: string; replyTo?: number }>;
      };
      const first = await history();
      const kouMessage = first.messages.find((m) => m.kind === "message" && m.text === "respuesta de kou");
      const audioMessage = first.messages.find((m) => m.kind === "user" && m.text === "hola audio");
      assert.ok(kouMessage);
      assert.ok(audioMessage);
      assert.match(incoming[0]?.text ?? "", /\[audio .*\(transcribed\)\]: hola audio/);

      assert.equal((await post(r.base, "/message", { text: "a esto", replyTo: kouMessage.id }, r.token)).status, 202);
      await until(() => incoming.length === 2);
      assert.equal(incoming[1]?.replyTo, kouMessage.id);
      assert.match(incoming[1]?.replyContent ?? "", /Message #\d+ · from Kou · message/);
      assert.match(incoming[1]?.replyContent ?? "", /Text: respuesta de kou/);

      assert.equal((await post(r.base, "/message", { text: "o a esto", replyTo: audioMessage.id }, r.token)).status, 202);
      await until(() => incoming.length === 3);
      assert.equal(incoming[2]?.replyTo, audioMessage.id);
      assert.match(incoming[2]?.replyContent ?? "", /from User · audio/);
      assert.match(incoming[2]?.replyContent ?? "", /Transcription: hola audio/);
      assert.match(incoming[2]?.replyContent ?? "", /Audio: .*voice\.wav/);

      assert.equal((await post(r.base, "/message", { text: "sin destino", replyTo: 99999 }, r.token)).status, 202);
      await until(() => incoming.length === 4);
      assert.equal(incoming[3]?.replyTo, undefined);
      assert.equal(incoming[3]?.replyContent, undefined);

      const after = await history();
      assert.deepEqual(
        after.messages.filter((m) => m.kind === "user" && m.text !== "hola audio").map((m) => [m.text, m.replyTo]),
        [["a esto", kouMessage.id], ["o a esto", audioMessage.id], ["sin destino", undefined]],
      );
    } finally {
      r.close();
    }
  }));
it("attaches tasks to messages and uploads as structured content", () =>
  withDir("kou-push-user-task-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    const incoming: Array<{
      text: string;
      replyContent?: string;
      todo?: { id: string; title: string; due?: string };
    }> = [];
    try {
      r.channel.receive(async (event) => {
        incoming.push({
          text: event.text,
          ...(event.replyContent !== undefined ? { replyContent: event.replyContent } : {}),
          ...(event.todo !== undefined ? { todo: event.todo } : {}),
        });
      });
      const history = async () => (await (await fetch(`${r.base}/history`, { headers: auth(r.token) })).json()) as {
        messages: Array<{ id: number; kind: string; text: string; todo?: { id: string; title: string; due?: string } }>;
      };

      const task = { id: "t-1", title: "Buscar algo sobre Goku", due: "2026-12-20" };
      assert.equal((await post(r.base, "/message", { text: "mira esta tarea", todo: task }, r.token)).status, 202);
      await until(() => incoming.length === 1);
      assert.deepEqual(incoming[0], { text: "mira esta tarea", todo: task });

      // A task by itself is a valid message; malformed tasks reject the message.
      assert.equal((await post(r.base, "/message", { text: "", todo: { id: "t-2", title: "Solo tarea" } }, r.token)).status, 202);
      await until(() => incoming.length === 2);
      assert.deepEqual(incoming[1], { text: "", todo: { id: "t-2", title: "Solo tarea" } });

      assert.equal((await post(r.base, "/message", { text: "sin tarea", todo: { id: "", title: "Rota" } }, r.token)).status, 400);

      assert.equal((await post(r.base, "/message", { text: "", todo: { id: "t-3", title: "   " } }, r.token)).status, 400);

      // Uploads carry the task in the query string too; malformed values reject the upload.
      const query = encodeURIComponent(JSON.stringify({ id: "t-2", title: "Solo tarea", due: "2027-01-05" }));
      const upload = await fetch(`${r.base}/upload?name=note.txt&caption=adjunto&todo=${query}`, {
        method: "POST",
        headers: { ...auth(r.token), "content-type": "text/plain" },
        body: new Uint8Array([1, 2, 3]),
      });
      assert.equal(upload.status, 202);
      await until(() => incoming.length === 3);
      assert.match(incoming[2]?.text ?? "", /^\[file .*note\.txt \(text\/plain\)\] adjunto$/);
      assert.deepEqual(incoming[2]?.todo, { id: "t-2", title: "Solo tarea", due: "2027-01-05" });

      const broken = await fetch(`${r.base}/upload?name=rota.txt&caption=&todo=notjson`, {
        method: "POST",
        headers: { ...auth(r.token), "content-type": "text/plain" },
        body: new Uint8Array([4]),
      });
      assert.equal(broken.status, 400);

      // The task is persisted on the user event and rendered when that message is quoted.
      const messages = (await history()).messages;
      const source = messages.find((m) => m.kind === "user" && m.text === "mira esta tarea");
      assert.ok(source);
      assert.deepEqual(source.todo, task);
      assert.equal(messages.length, 3);
      assert.equal((await post(r.base, "/message", { text: "sobre esto", replyTo: source.id }, r.token)).status, 202);
      await until(() => incoming.length === 4);
      assert.match(incoming[3]?.replyContent ?? "", /from User · message/);
      assert.match(incoming[3]?.replyContent ?? "", /Task: Buscar algo sobre Goku \(t-1, due 2026-12-20\)/);
    } finally {
      r.close();
    }
  }));
it("streams reactions to the incoming event id and restores the latest emoji on paged history", () =>
  withDir("kou-push-reactions-", async (dir) => {
    const r = await rig(dir);
    const gateway = new Gateway({
      channels: [r.channel],
      handle: async (text, ctx) => {
        const match = /^\[msg:(\d+)\] hello$/.exec(text);
        assert.ok(match && ctx.react);
        const send = createSendMessageTool({ dataDir: dir, policy: policyFor(dir), reactRef: { fn: ctx.react } },
          { used: false, silent: false, bubbles: ctx.deliverBubbles });
        assert.deepEqual(await runExecute(send, { kind: "react", replyTo: match[1], emoji: "👍" }), { delivered: true });
        return "";
      },
    });
    let cursor = 0;
    let messageId = 0;
    try {
      r.channel.receive(async (incoming) => { await gateway.incoming(incoming); });
      assert.equal((await post(r.base, "/message", { text: "hello" }, r.token)).status, 202);
      await until(() => r.channel.events.since(0).some((event) => event.kind === "reaction"));
      const pending = await fetch(`${r.base}/pending?since=0`, { headers: auth(r.token) });
      const { events } = await pending.json() as { events: Array<{ kind: string; id: number; messageId?: number; emoji?: string; at: string }> };
      messageId = events.find((event) => event.kind === "user")!.id;
      const reaction = events.find((event) => event.kind === "reaction");
      assert.deepEqual(reaction, { kind: "reaction", sessionId: "kou", id: reaction?.id, messageId, emoji: "👍", at: reaction?.at });
      assert.equal(new Date(reaction!.at).toISOString(), reaction!.at);
      cursor = events.at(-1)!.id;
      const live = fetch(`${r.base}/pending?since=${cursor}&wait=5000`, { headers: auth(r.token) });
      await r.channel.react("owner", messageId, "🎉");
      const update = await (await live).json() as { events: Array<{ kind: string; messageId?: number; emoji?: string }> };
      assert.deepEqual(update.events.filter((event) => event.kind === "reaction")
        .map(({ messageId, emoji }) => [messageId, emoji]), [[messageId, "🎉"]]);
      await assert.rejects(r.channel.react("owner", reaction!.id, "😂"), /No matching message/);
    } finally {
      gateway.close();
      await gateway.drain();
      r.close();
    }
    const reopened = await rig(dir);
    try {
      const history = await fetch(`${reopened.base}/history?before=${messageId + 1}&limit=1`, { headers: auth(r.token) });
      const { messages } = await history.json() as { messages: Array<{ id: number; reaction?: string }> };
      assert.deepEqual(messages.map(({ id, reaction }) => [id, reaction]), [[messageId, "🎉"]]);
    } finally {
      reopened.close();
    }
  }));

it("rejects invalid targets and never acknowledges a failed durable write", () =>
  withDir("kou-push-accept-", async (dir) => {
    const r = await rig(dir, { dataDir: dir });
    const received: string[] = [];
    try {
      r.channel.receive(async ({ text }) => { received.push(text); });
      assert.equal((await post(r.base, "/message", { text: "first" }, r.token)).status, 202);
      for (const value of [{ userMessageId: "1" }, { userMessageId: null }, { userMessageID: 1 }, { errorId: 500 }]) {
        assert.equal((await post(r.base, "/retry", value, r.token)).status, 400);
      }
      for (const value of [{ text: 5 }, { text: "test", sessionId: 2 }, { text: "test", replyTo: "1" }]) {
        assert.equal((await post(r.base, "/message", value, r.token)).status, 400);
      }
      assert.equal(r.channel.events.since(0).length, 1);
      r.channel.events.push = r.channel.events.pushMany = () => { throw new Error("simulated write failure"); };
      assert.equal((await post(r.base, "/message", { text: "second" }, r.token)).status, 500);
      assert.equal((await post(r.base, "/retry", {}, r.token)).status, 500);
      assert.deepEqual(received, ["first"]);
    } finally {
      r.close();
    }
  }));
