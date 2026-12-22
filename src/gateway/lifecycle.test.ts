// The life of one turn: the question and its answer, the failure, the aborted start
// and the progress bubble.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { until, withDir } from "../testing/toolkit.js";
import { Session, appendMessages, loadTranscript } from "../session/index.js";
import { CHAT_SESSION_ID } from "../app/config.js";
import { FREE_TEXT_OPTION } from "../tools/ask-user.js";
import type { Channel, Incoming, Outgoing, ProgressEvent } from "./channel.js";
import { Gateway, turnFailedNotice } from "./gateway.js";
import type { LoopContext } from "./gateway.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const incoming = (text: string): Incoming => ({ id: `lc-${seq++}`, user: "me", channel: "console", text });
const replyOf = (turn: Promise<Outgoing>): Promise<string> => turn.then((o) => o.text, (e: Error) => `error: ${e.message}`);

type Fake = Channel & { sent: Outgoing[]; bubbles: string[][]; typing: number; closes: number; press(user: string, data: string): boolean };
const fakeChannel = (): Fake => {
  let current: string[] | undefined;
  let answer: ((user: string, data: string) => boolean) | undefined;
  const channel: Fake = {
    name: "console", sent: [], bubbles: [], typing: 0, closes: 0,
    receive: () => undefined,
    send: async (out) => { channel.sent.push(out); },
    onAnswer: (handler) => { answer = handler; },
    press: (user, data) => answer?.(user, data) ?? false,
    progress: async (_user, ev: ProgressEvent) => { if (current === undefined) channel.bubbles.push((current = [])); current.push(ev.tool); },
    startTyping: () => { channel.typing += 1; return () => { channel.closes += 1; }; },
    resetProgress: () => { current = undefined; channel.closes += 1; },
  };
  return channel;
};

const askHandle = async (text: string, ctx: LoopContext): Promise<string> => {
  if (text !== "ask") {
    await ctx.deliver?.(`echo: ${text}`);
    return `echo: ${text}`;
  }
  const outcome = await ctx.ask?.({ question: "Delete or archive?", options: ["delete", "archive"] });
  const answer = outcome?.status === "answered" ? outcome.answer : outcome?.status === "no-answer" ? outcome.note : "no-answer";
  await ctx.deliver?.(`got: ${answer}`);
  return `got: ${answer}`;
};

describe("the question and its life", () => {
  const asked = async (answer: (gateway: Gateway, channel: Fake) => Promise<void>, questionTimeoutMs = 0) => {
    const channel = fakeChannel();
    const gateway = new Gateway({ channels: [channel], questionTimeoutMs, handle: askHandle });
    const turn = replyOf(gateway.incoming(incoming("ask")));
    await until(() => channel.sent.length === 1);
    await answer(gateway, channel);
    const out = await turn;
    await gateway.drain();
    return { question: channel.sent[0] as Outgoing, out, channel };
  };

  it("delivers the question with its free-text choice and takes the answer by text or by button", async () => {
    const ways: Array<[string, (gateway: Gateway, channel: Fake) => Promise<void>]> = [
      ["typed", async (gateway) => void (await gateway.incoming(incoming("archive")))],
      ["pressed", async (_gateway, channel) => {
        const choice = channel.sent[0]?.buttons?.find((b) => b.text === "archive");
        assert.equal(channel.press("me", choice?.callback_data ?? ""), true);
      }],
    ];
    for (const [label, answer] of ways) {
      const { question, out } = await asked(answer);
      const offered = question.buttons?.map((b) => b.text) ?? [];
      assert.match(question.text, /Delete or archive\?/, label);
      assert.deepEqual([...offered].sort(), ["archive", "delete", FREE_TEXT_OPTION].sort(), `${label}: the choices plus their own words`);
      assert.equal(out, "got: archive", label);
    }
  });

  it("keeps waiting on an invalid answer and releases on a loose text, an abort or the deadline", async () => {
    const invalid = await asked(async (gateway) => {
      for (const text of ["9", "1, 2"]) assert.deepEqual([(await gateway.incoming(incoming(text))).text, gateway.isBusy()], ["", true], `${text} is not an answer`);
      await gateway.incoming(incoming("delete"));
    });
    assert.equal(invalid.out, "got: delete", "the question survived the invalid choices");

    let loose = "";
    const releases: Array<[string, number, (gateway: Gateway) => Promise<void>, RegExp, number]> = [
      ["a loose message", 0, async (gateway) => void (loose = (await gateway.incoming(incoming("hola"))).text), /cancelled|interrupted/, 0],
      ["an abort", 0, async (gateway) => void gateway.abortInProgress(), /cancelled|interrupted/, 0],
      ["the deadline", 60, async () => undefined, /did not answer within the time limit/i, 1],
    ];
    for (const [label, budget, release, expected, answers] of releases) {
      const { out, channel } = await asked(release, budget);
      assert.match(out, expected, label);
      assert.equal(channel.sent.filter((o) => o.text.startsWith("got:")).length, answers, `${label}: no answer invented`);
    }
    assert.equal(loose, "echo: hola", "a loose message becomes a turn of its own");
  });
});

describe("the turn that does not finish", () => {
  it("keeps the person's message and warns once per failed turn, including after a partial reply", async () => {
    const runs: Array<[string, (text: string, ctx: LoopContext) => Promise<string>, string[]]> = [
      ["nothing delivered", async () => { throw new Error("provider 502"); }, [turnFailedNotice("provider 502")]],
      ["partial reply", async (_text, ctx) => { await ctx.deliver?.("ya te respondí"); throw new Error("provider 502"); }, ["ya te respondí", turnFailedNotice("provider 502")]],
    ];
    for (const [label, handle, notice] of runs) {
      await withDir("kou-lc-fail-", async (dir) => {
        const channel = fakeChannel();
        const gateway = new Gateway({ channels: [channel], handle, session: new Session({ dataDir: dir, agentId: CHAT_SESSION_ID }) });
        for (let i = 0; i < 2; i++) await assert.rejects(gateway.incoming(incoming("pedido importante")), /provider 502/, label);
        assert.deepEqual(channel.sent.map((o) => o.text), [...notice, ...notice], `${label}: one notice per turn, never repeated`);
        assert.deepEqual((await loadTranscript(dir, CHAT_SESSION_ID)).map((m) => m.content), ["pedido importante", "pedido importante"], `${label}: the message survives`);
      });
    }
  });

  it("never notifies a harness-injected turn: a failed helper is not the person's request", () =>
    withDir("kou-lc-fail-injected-", async (dir) => {
      const channel = fakeChannel();
      const gateway = new Gateway({
        channels: [channel],
        handle: async () => { throw new Error("provider 502"); },
        session: new Session({ dataDir: dir, agentId: CHAT_SESSION_ID }),
      });
      await appendMessages(dir, CHAT_SESSION_ID, [{ role: "assistant", name: "delegate_task", content: "[subagent finished] helper result" }]);
      await assert.rejects(
        gateway.schedule({ id: "sub-delegate", user: "me", channel: "console", text: "helper result", name: "delegate_task" }),
        /provider 502/,
      );
      assert.deepEqual(channel.sent, [], "no retry prompt for a turn the person did not start");
      const stored = await loadTranscript(dir, CHAT_SESSION_ID);
      assert.deepEqual(stored.map(({ role, name }) => [role, name]), [["assistant", "delegate_task"]]);
    }));

  it("never starts a turn aborted by its pre-run bookkeeping and leaves the slot free", () =>
    withDir("kou-lc-abort-", async (dir) => {
      const started: string[] = [];
      const gateway = new Gateway({
        channels: [fakeChannel()],
        handle: async (text, ctx) => { started.push(text); await ctx.deliver?.(`echo: ${text}`); return `echo: ${text}`; },
        session: { recordTurn: async () => { await sleep(60); } },
      });
      const cut = assert.rejects(gateway.incoming(incoming("A")), /interrupted/);
      await sleep(20);
      const second = await gateway.incoming(incoming("B"));
      await cut;
      assert.deepEqual([started, second.text, gateway.isBusy()], [["B"], "echo: B", false], "the aborted turn never reached the loop and the slot is free");
      await gateway.drain();
    }));
});

describe("the progress bubble", () => {
  const running = (channel: Fake): Gateway =>
    new Gateway({
      channels: [channel],
      handle: async (text, ctx) => {
        ctx.onProgress?.({ tool: "exec", detail: "ls" });
        if (text === "A") {
          await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
          return "A interrupted";
        }
        ctx.onProgress?.({ tool: "read", detail: "a.txt" });
        await ctx.deliver?.(`echo: ${text}`);
        return `echo: ${text}`;
      },
    });
  it("arrives in order with typing, and an interrupt closes the bubble for a fresh one", () =>
    withDir("kou-lc-prog-", async () => {
      const channel = fakeChannel();
      const gateway = running(channel);
      assert.equal((await gateway.incoming(incoming("hi"))).text, "echo: hi");
      await gateway.drain();
      assert.deepEqual(channel.bubbles, [["exec", "read"]], "one bubble, in the order the tools ran");
      assert.ok(channel.typing >= 1 && channel.closes >= 1, "the channel showed it was working and closed the bubble");

      const bubble = fakeChannel();
      const interrupting = running(bubble);
      const a = interrupting.incoming(incoming("A"));
      await until(() => bubble.bubbles.length === 1);
      const b = interrupting.incoming(incoming("B"));
      await Promise.allSettled([a, b]);
      await interrupting.drain();
      assert.deepEqual(bubble.bubbles, [["exec"], ["exec", "read"]], "the interrupt closed the bubble and the next turn got its own");
    }));
});
