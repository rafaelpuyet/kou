import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { type LanguageModel, zodSchema } from "ai";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { z } from "zod";
import { CHAT_SESSION_ID } from "../../app/config.js";
import { testModel } from "../../app/turn/turn-test-helpers.js";
import { createHandleTurn } from "../../app/turn/turn.js";
import type { KouConfig } from "../../config/index.js";
import { loadTranscript, Session } from "../../session/index.js";
import { policyFor, until, withDir } from "../../testing/toolkit.js";
import { Policy } from "../../tools/policy.js";
import { createBaseTools } from "../../tools/base.js";
import { Gateway } from "../gateway.js";
import { PushChannel } from "./channel.js";
import type { PushApproval } from "./queue.js";
import { captureApprovalTools, configureApprovalRecovery } from "./recovery.js";

const COMMAND = `node -e "require('node:fs').appendFileSync('marker', 'ran'); console.log('tool-result-marker')"`;
const ARGS = { command: COMMAND, cwd: "work", background: false };
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type Change = "expired" | "missing" | "invalid" | "defaulted" | "policy" | "context";

async function boot(dir: string, first: boolean, change?: Change) {
  const channel = new PushChannel({ port: 0, host: "127.0.0.1", dataDir: dir, printPairing: false, approvalTimeout: 120_000 });
  const policy = new Policy({ dataDir: dir, toolRules: { bash: change === "policy" ? "deny" : "ask" } });
  const tools = createBaseTools({
    dataDir: dir, policy,
    sendRef: { used: false, silent: false },
    ...(change === "context" ? { writableRoots: [dir] } : {}),
  });
  if (change === "missing") {
    delete tools["bash"];
  } else if (change === "invalid") {
    tools["bash"] = { ...tools["bash"]!, inputSchema: zodSchema(z.object({ command: z.number() })) };
  } else if (change === "defaulted") {
    tools["bash"] = {
      ...tools["bash"]!,
      inputSchema: zodSchema(z.object({
        command: z.string().min(1),
        timeoutMs: z.number().int().positive().default(1000),
        cwd: z.string().default("."),
        background: z.boolean().default(false),
        description: z.string().optional(),
        shell: z.string().default("bash"),
      })),
    };
  }
  let modelCalls = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: "stream-start", warnings: [] },
        ...(modelCalls++ === 0
          ? [{ type: "tool-call" as const, toolCallId: "mock-call", toolName: first ? "bash" : "send_message",
              input: JSON.stringify(first ? ARGS : { text: "[SILENT]" }) }]
          : [{ type: "text-start" as const, id: "text" }, { type: "text-delta" as const, id: "text", delta: "Done" },
              { type: "text-end" as const, id: "text" }]),
        { type: "finish", usage: USAGE, finishReason: { unified: "stop", raw: "stop" } },
      ]),
    }),
  });
  const session = new Session({ dataDir: dir, agentId: CHAT_SESSION_ID });
  const gateway = new Gateway({
    channels: [channel],
    session,
    handle: createHandleTurn({
      config: { memoryDir: "", compactionThreshold: 0.8 } as unknown as KouConfig,
      dataDir: dir, skillsDirs: [],
      memoryLimits: { user: 1375, memory: 2200 }, systemChannel: "push",
      tools: captureApprovalTools(tools),
      createProviderFor: () => ({
        kind: "openai-compatible", model: model as unknown as LanguageModel, provider: "test", modelId: "test", baseURL: "",
      }),
      resolveModel: () => testModel("test"),
      enqueueJournal: async () => undefined,
    }),
  });
  configureApprovalRecovery({
    channel, gateway, policy, tools,
    recordTurn: (messages, sessionId) => session.recordTurn(messages, sessionId),
  });
  const port = await channel.listen();
  const base = `http://127.0.0.1:${port}`;
  channel.receive(async (msg) => { await gateway.incoming(msg).catch(() => undefined); });
  return {
    channel, gateway, model, base,
    stop: async () => {
      gateway.close();
      channel.stop();
      gateway.abortInProgress();
      await gateway.drain();
    },
  };
}

async function post(base: string, path: string, body: unknown, token = ""): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function pendingOnDisk(dir: string, sessionId?: string): Promise<{ token: string; approval: PushApproval }> {
  mkdirSync(join(dir, ARGS.cwd));
  const app = await boot(dir, true);
  try {
    const response = await post(app.base, "/pair", { code: app.channel.store.newPairCode(), name: "Test phone" });
    assert.equal(response.status, 200);
    const { token } = await response.json() as { token: string };
    assert.equal((await post(app.base, "/message", { text: "Run the tool", sessionId }, token)).status, 202);
    const approvalEvent = () => app.channel.events.since(0).find((e) => e.kind === "approval");
    await until(() => approvalEvent() !== undefined, 10_000);
    return { token, approval: approvalEvent()! };
  } finally {
    await app.stop();
  }
}

for (const answer of ["once", "no"] as const) {
  it(`resolves ${answer} after a restart and ignores competing duplicate answers`, () =>
    withDir("kou-approval-restart-", async (dir) => {
      const { token, approval } = await pendingOnDisk(dir);
      const app = await boot(dir, false);
      try {
        const { approvals } = await (await fetch(`${app.base}/history`, {
          headers: { authorization: `Bearer ${token}` },
        })).json() as { approvals: PushApproval[] };
        assert.equal(approvals[0]?.requestId, approval.requestId);
        assert.ok(!("recovery" in approvals[0]!));
        const reply = () => post(app.base, "/answer", { requestId: approval.requestId, side: answer }, token);
        assert.deepEqual((await Promise.all([reply(), reply()])).map((r) => r.status).sort(), [200, 404]);
        await app.gateway.drain();
        const done = app.channel.events.since(approval.id).filter((e) => e.kind === "approval-done");
        assert.deepEqual(done.map((e) => [e.requestId, e.side]), [[approval.requestId, answer]]);
        const marker = join(dir, ARGS.cwd, "marker");
        if (answer === "no") {
          assert.equal(existsSync(marker), false);
          assert.equal(app.model.doStreamCalls.length, 0);
          assert.match(JSON.stringify(await loadTranscript(dir, CHAT_SESSION_ID)), /approval denied/);
        } else {
          assert.equal(readFileSync(marker, "utf8"), "ran");
          const prompt = app.model.doStreamCalls[0]?.prompt;
          assert.match(JSON.stringify(prompt?.filter((m) => m.role === "tool")), /tool-result-marker/);
          assert.match(JSON.stringify(await loadTranscript(dir, CHAT_SESSION_ID)), /tool-result-marker/);
        }
      } finally {
        await app.stop();
      }
      if (answer === "once") {
        const restarted = await boot(dir, false);
        try {
          const stale = await post(restarted.base, "/answer", { requestId: approval.requestId, side: answer }, token);
          assert.equal(stale.status, 404);
          assert.equal(readFileSync(join(dir, ARGS.cwd, "marker"), "utf8"), "ran");
        } finally {
          await restarted.stop();
        }
      }
    }));
}

const failures = {
  expired: /expired without an answer/,
  missing: /Tool "bash" is no longer available/,
  invalid: /arguments are invalid/,
  policy: /Blocked by policy/,
  context: /tool context changed/,
} satisfies Record<Exclude<Change, "defaulted">, RegExp>;

it("executes a saved approval whose arguments rely on defaults and optional fields", () =>
  withDir("kou-approval-defaults-", async (dir) => {
    const { token, approval } = await pendingOnDisk(dir);
    const app = await boot(dir, false, "defaulted");
    try {
      const response = await post(app.base, "/answer", { requestId: approval.requestId, side: "once" }, token);
      assert.equal(response.status, 200);
      await app.gateway.drain();
      assert.equal(readFileSync(join(dir, ARGS.cwd, "marker"), "utf8"), "ran");
    } finally {
      await app.stop();
    }
  }));

for (const change of Object.keys(failures) as Array<keyof typeof failures>) {
  it(`closes and reports approval failure (${change}) without executing the tool`, () =>
    withDir("kou-approval-rejected-", async (dir) => {
      const { token, approval } = await pendingOnDisk(dir, "work");
      if (change === "expired") {
        const db = new DatabaseSync(join(dir, "push", "queue.sqlite"));
        try {
          db.prepare("UPDATE events SET body=json_set(body,'$.expiresAt',1) WHERE id=?").run(approval.id);
        } finally { db.close(); }
      }
      const app = await boot(dir, false, change);
      try {
        const resolvesAtAnswer = change === "context" || change === "policy";
        if (!resolvesAtAnswer) {
          const response = await fetch(`${app.base}/history`, { headers: { authorization: `Bearer ${token}` } });
          assert.deepEqual((await response.json() as { approvals: unknown[] }).approvals, []);
        }
        const response = await post(app.base, "/answer", { requestId: approval.requestId, side: "once" }, token);
        assert.equal(response.status, resolvesAtAnswer ? 200 : 404);
        await app.gateway.drain();
        const events = app.channel.events.since(approval.id);
        const done = events.find((e) => e.kind === "approval-done");
        assert.equal(done?.side, resolvesAtAnswer ? "once" : change === "expired" ? "expired" : "unavailable");
        const notice = events.find((e) => e.kind === "notice");
        assert.match(notice?.text ?? "", failures[change]);
        assert.equal(notice?.sessionId, "work");
        assert.equal(existsSync(join(dir, ARGS.cwd, "marker")), false);
      } finally {
        await app.stop();
      }
    }));
}
