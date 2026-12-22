// The gateway's side of one conversation: the turn it builds, the liveness guard
// that cuts a dead turn, and the scheduled result.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { withDir, withEnv } from "../testing/toolkit.js";
import { Session, loadTranscript } from "../session/index.js";
import { CHAT_SESSION_ID } from "../app/config.js";
import { countUserMessages } from "../review/self-review.js";
import type { Incoming, Outgoing, ProgressEvent } from "./channel.js";
import { TestChannel } from "../testing/channel.js";
import { CallChannel } from "./call/channel.js";
import { Gateway, TURN_FAILED_NOTICE, turnFailedNotice, turnInactivityNotice } from "./gateway.js";
import { TurnInactivityError, formatInactivityMs, isTurnInactivity } from "./turn-liveness.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const incoming = (text: string, user = "me"): Incoming => ({ id: `in-${seq++}`, user, channel: "console", text });
const contents = async (dir: string): Promise<string[]> => (await loadTranscript(dir, CHAT_SESSION_ID)).map((m) => m.content);

class ProgressChannel extends TestChannel {
  readonly lines: string[] = [];
  async progress(_user: string, ev: ProgressEvent): Promise<void> { this.lines.push(ev.tool); }
}

describe("gateway: receive and build the turn", () => {
  it("stamps and delivers each incoming shape with its attached task, and keeps profiles apart", () =>
    withDir("kou-in-", async (dir) => {
      const sent = new TestChannel();
      const seen: string[] = [];
      const gateway = new Gateway({
        channels: [sent],
        handle: async (text, ctx) => { seen.push(text); await ctx.deliver?.(`echo: ${text}`); return `echo: ${text}`; },
        session: new Session({ dataDir: dir, agentId: CHAT_SESSION_ID }),
      });
      const reply = "[Message #7 · from Kou · message]\nText: earlier";
      const cases: Array<[Incoming, string]> = [
        [incoming("hi"), "echo: hi"],
        [{ ...incoming("hi"), messageId: 42 }, "echo: [msg:42] hi"],
        [{ ...incoming("hi"), messageId: 42, replyTo: 7, replyContent: reply },
          `echo: [msg:42] [replying to #7]\n${reply}\n[/replying]\nhi`],
        [{ ...incoming("mira esta tarea"), messageId: 42, todo: { id: "t-1", title: "Buscar algo sobre Goku", due: "2026-12-20" } },
          "echo: [msg:42] [attached task t-1]\nTitle: Buscar algo sobre Goku\nDue: 2026-12-20\n[/attached task]\nmira esta tarea"],
      ];
      for (const [msg, expected] of cases) {
        const out = await gateway.incoming(msg);
        assert.deepEqual([out.user, out.channel, out.text, sent.sent.at(-1)?.text], ["me", "console", expected, expected]);
      }
      assert.deepEqual(seen.map((text) => text.replace(reply, "")), [
        "hi", "[msg:42] hi", "[msg:42] [replying to #7]\n\n[/replying]\nhi",
        "[msg:42] [attached task t-1]\nTitle: Buscar algo sobre Goku\nDue: 2026-12-20\n[/attached task]\nmira esta tarea",
      ], "the platform message id and task ride in the model's text");
      const stored = await loadTranscript(dir, CHAT_SESSION_ID);
      assert.deepEqual(stored.filter((m) => m.role === "user").map((m) => m.content), ["hi", "hi", "hi", "mira esta tarea"],
        "attached task metadata stays out of the user's text");
      for (const m of stored) assert.match(m.at ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, "stamped");

      const profile = (name: string, tag: string): Gateway => new Gateway({ channels: [new TestChannel()],
        handle: async (text) => `${tag}: ${text}`, session: new Session({ dataDir: join(dir, name), agentId: CHAT_SESSION_ID }) });
      const one = profile("one", "p1");
      const two = profile("two", "p2");
      await one.incoming(incoming("hola"));
      await two.incoming(incoming("chau"));
      assert.deepEqual(await contents(join(dir, "one")), ["hola", "p1: hola"]);
      assert.deepEqual(await contents(join(dir, "two")), ["chau", "p2: chau"], "nothing crossed profiles");
      await assert.rejects(one.incoming({ ...incoming("x"), channel: "nope" }), /channel not registered/);
      await assert.rejects(one.incoming(incoming("   ")), /empty text/);
    }));

  it("interrupts the turn in flight, keeps a hung-up call's status out of chat, and reports failure once", () =>
    withDir("kou-in-interrupt-", async (dir) => {
      const statuses: string[] = [];
      const chat = Object.assign(new TestChannel(), {
        turnStatus: ({ state }: { state: string }) => { statuses.push(state); },
      });
      const hangup = new AbortController();
      const call = new Gateway({
        channels: [chat, new CallChannel()],
        handle: async () => { hangup.abort(); return ""; },
      });
      try {
        await assert.rejects(call.incoming({ ...incoming("called"), channel: "call", signal: hangup.signal }), { name: "AbortError" });
        assert.deepEqual(statuses, [], "a hung-up call does not touch the chat feed");
      } finally { call.close(); }

      const noisy = new TestChannel();
      let started: () => void = () => undefined;
      const listening = new Promise<void>((r) => { started = r; });
      const interrupting = new Gateway({
        channels: [noisy],
        handle: async (text, ctx) => {
          if (text === "slow") {
            const cut = once(ctx.signal, "abort");
            started();
            await cut;
            throw ctx.signal.reason;
          }
          await ctx.deliver?.(`echo: ${text}`);
          return `echo: ${text}`;
        },
      });
      const first = interrupting.incoming(incoming("slow"));
      await listening;
      assert.equal((await interrupting.incoming(incoming("fast"))).text, "echo: fast");
      await assert.rejects(first, /interrupted/);
      assert.deepEqual(noisy.sent.map((o) => o.text), ["echo: fast"], "the interrupted turn delivers nothing");
      await interrupting.drain();

      const failed = new TestChannel();
      const failing = new Gateway({
        channels: [failed],
        handle: async () => { throw new Error("provider 502"); },
        session: new Session({ dataDir: dir, agentId: CHAT_SESSION_ID }),
      });
      await assert.rejects(failing.incoming(incoming("pedido")), /provider 502/);
      const notice = failed.sent[0]?.text ?? "";
      assert.match(notice, /^the turn stopped: provider 502/, "the harness, not the model, tells the person");
      assert.doesNotMatch(notice, /\/retry|\/model/, "a text-only notice offers no chat commands");
      assert.equal(turnFailedNotice("").split("\n")[0], TURN_FAILED_NOTICE, "no reason, no colon");
      assert.deepEqual(await contents(dir), ["pedido"], "the message survives the failure");
    }));

  it("runs a scheduled result after the turn in flight, as a named message, and skips obsolete ones", () =>
    withDir("kou-in-sched-", async (dir) => {
      const order: string[] = [];
      let inLoop: () => void = () => undefined;
      const turnStarted = new Promise<void>((r) => { inLoop = r; });
      const channel = new TestChannel();
      const statuses: string[] = [];
      Object.assign(channel, { turnStatus: ({ state }: { state: string }) => { statuses.push(state); } });
      const gateway = new Gateway({
        channels: [channel],
        handle: async (text, ctx) => {
          order.push(`start:${text}`);
          if (text === "hola") inLoop();
          await sleep(60);
          order.push(`end:${text}`);
          await ctx.deliver?.(`echo: ${text}`);
          return `echo: ${text}`;
        },
        session: new Session({ dataDir: dir, agentId: CHAT_SESSION_ID }),
      });
      const userTurn = gateway.incoming(incoming("hola"));
      await turnStarted;
      const result = gateway.schedule({ id: "sub-1", user: "me", channel: "console", text: "goal done", name: "delegate_task" });
      await Promise.all([userTurn, result]);
      assert.deepEqual(order, ["start:hola", "end:hola", "start:goal done", "end:goal done"]);
      const all = await loadTranscript(dir, CHAT_SESSION_ID);
      assert.deepEqual(all.map((m) => [m.role, m.name ?? "", m.content]),
        [["user", "", "hola"], ["assistant", "", "echo: hola"], ["assistant", "", "echo: goal done"]]);
      assert.equal(countUserMessages(all), 1, "a subagent result is not the person's message");
      gateway.close();
      await assert.rejects(gateway.schedule({ id: "sub-2", user: "me", channel: "console", text: "x", name: "delegate_task" }), /closed/);

      const skipped = new TestChannel();
      const skippedStatuses: string[] = [];
      Object.assign(skipped, { turnStatus: ({ state }: { state: string }) => { skippedStatuses.push(state); } });
      const turns: string[] = [];
      const obsolete = new Gateway({
        channels: [skipped],
        handle: async (text) => { turns.push(text); return "checked"; },
      });
      try {
        await obsolete.schedule({ ...incoming("obsolete case"), name: "routine_notification" }, undefined, async () => false);
        assert.deepEqual([skippedStatuses, turns, skipped.sent], [[], [], []], "an obsolete notification is skipped silently");
        await obsolete.schedule({ ...incoming("current case"), name: "routine_notification" }, undefined, async () => true);
        assert.deepEqual(turns, ["current case"]);
        assert.deepEqual(skippedStatuses, [], "an internal turn publishes no chat turn status");
      } finally { obsolete.close(); }
    }));

  it("cuts a silent turn with its exact reason and leaves a live response or a running tool alone", () =>
    withEnv({ KOU_TURN_INACTIVITY_MS: "120" }, () =>
      withDir("kou-in-live-", async () => {
        const channel = new ProgressChannel();
        const gateway = new Gateway({
          channels: [channel],
          handle: async (text, ctx) => {
            if (text === "silent") await new Promise<never>((_r, rej) => ctx.signal.addEventListener("abort", () => rej(ctx.signal.reason), { once: true }));
            if (text === "talking") for (let i = 0; i < 6; i++) { await sleep(50); await ctx.onMessages?.([]); }
            if (text === "tool") for (let i = 0; i < 6; i++) { await sleep(50); ctx.onProgress?.({ tool: "exec", detail: "ls" }); }
            await ctx.deliver?.(`echo: ${text}`);
            return `echo: ${text}`;
          },
        });
        await assert.rejects(gateway.incoming(incoming("silent")), /no activity for 120 ms/);
        assert.deepEqual(channel.sent.map((o) => o.text), ["the turn was stopped: no activity for less than a second — try again"]);
        assert.equal((await gateway.incoming(incoming("talking"))).text, "echo: talking", "a live response is not cut");
        assert.equal((await gateway.incoming(incoming("tool"))).text, "echo: tool", "a running tool is not cut");
        assert.equal(channel.lines.length, 6);
        assert.equal(formatInactivityMs(3_600_000), "1 hour");
        assert.equal(turnInactivityNotice(new TurnInactivityError(120)), "the turn was stopped: no activity for less than a second — try again");
        assert.deepEqual([isTurnInactivity(new TurnInactivityError(120)), isTurnInactivity(new Error("x"))], [true, false], "only the guard's own reason is a cut");
        process.env["KOU_TURN_INACTIVITY_MS"] = "0";
        const idle = new Gateway({ channels: [new TestChannel()], handle: async (text) => { await sleep(200); return `slow: ${text}`; } });
        assert.equal((await idle.incoming(incoming("slow"))).text, "slow: slow", "a zero budget disables the guard");
        await gateway.drain();
        await idle.drain();
      })));

  it("passes slash-prefixed text to the agent as an ordinary message", () =>
    withDir("kou-in-slash-", async (dir) => {
      const seen: string[] = [];
      const channel = new TestChannel();
      const gateway = new Gateway({
        channels: [channel],
        handle: async (text) => { seen.push(text); return `ok: ${text}`; },
        session: new Session({ dataDir: dir, agentId: CHAT_SESSION_ID }),
      });
      const commands = ["/stop", "/model openai/gpt-4o-mini", "/retry", "/vault add login Personal"];
      for (const text of commands) {
        const out = await gateway.incoming(incoming(text));
        assert.equal(out.text, `ok: ${text}`);
      }
      assert.deepEqual(seen, commands, "no slash text is intercepted as a command");
    }));
});
