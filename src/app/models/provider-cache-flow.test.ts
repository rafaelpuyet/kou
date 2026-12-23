// Stable relay cache identities for background work that runs outside a turn scope.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { appendMessages } from "../../session/store.js";
import { Policy } from "../../tools/policy.js";
import { ToolRegistry } from "../../tools/registry.js";
import { withDir } from "../../testing/toolkit.js";
import { currentProviderSessionKey } from "../../llm/provider-fetch.js";
import { currentRunScope } from "../../tools/run-scope.js";
import { createReview } from "../review.js";
import { createSubagentWiring } from "../app-goal-review.js";
import { createJournal } from "../app-journal.js";
import { textStream, toolCallStream } from "../turn/turn-test-helpers.js";

describe("background model calls keep a stable provider cache key", () => {
  it("keys self-review per chat session across queue runs and restarts", async () => {
    await withDir("kou-review-cache-", async (dir) => {
      const keys: Array<string | undefined> = [];
      const make = () => createReview({
        config: { memoryDir: "" }, dataDir: dir, policy: new Policy({ dataDir: dir }), skillsDirs: [dir],
        memoryLimits: { user: 100, memory: 100 }, systemChannel: "test", rawConfig: {},
        resolveModel: () => ({
          profile: "default", profileName: "Default", model: "test", fallback: "",
          reasoning: "provider-default", fallbackReasoning: "provider-default",
          contextWindowOverride: null, fallbackContextWindowOverride: null,
        }),
        createProviderFor: () => ({ model: {} }) as never,
        runCurator: () => {},
        runReview: async () => { keys.push(currentProviderSessionKey()); return ""; },
      });
      const force = async (review: ReturnType<typeof make>, sessionId: string) => {
        await review.forceReview({ user: "me", sessionId, signal: new AbortController().signal });
        await review.queue.drain();
      };
      await appendMessages(dir, "alpha", [{ role: "user", content: "first" }]);
      await force(make(), "alpha");
      await appendMessages(dir, "alpha", [{ role: "user", content: "second" }]);
      await force(make(), "alpha");
      await appendMessages(dir, "beta", [{ role: "user", content: "only" }]);
      await force(make(), "beta");
      assert.deepEqual(keys, ["review:alpha", "review:alpha", "review:beta"]);
    });
  });

  it("gives goal reviewers one stable key per worker session while each cycle keeps its run id", async () => {
    await withDir("kou-goal-cache-", async (dir) => {
      const keys: Array<string | undefined> = [];
      const runIds: Array<string | undefined> = [];
      let modelCalls = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => {
          modelCalls += 1;
          return {
            stream: modelCalls % 2 === 1
              ? toolCallStream("review_result", { verdict: "completed" })
              : textStream("done"),
          };
        },
        doGenerate: async () => { throw new Error("no generate"); },
      });
      const wiring = createSubagentWiring({
        base: { dataDir: dir, policy: new Policy({ dataDir: dir }) } as never,
        models: {
          resolveModel: () => ({ model: "test/model", fallback: "" }),
          modelForProfile: () => ({
            model: "test/model", fallback: "", modelError: undefined, observe: undefined,
            capabilities: { vision: false, audio: false, video: false },
          }),
          createProviderFor: () => {
            const scope = currentRunScope();
            keys.push(currentProviderSessionKey());
            runIds.push(scope?.sessionId);
            return { model: model as unknown as LanguageModel };
          },
          profileNames: [],
          resolveProfileId: (profile: string) => profile,
        } as never,
        tools: { registry: new ToolRegistry(), mcpCatalog: () => [] } as never,
        getApprovalChannels: () => [],
        getPushChannel: () => undefined,
      });
      const review = wiring.delegateDeps.review;
      assert.ok(review);
      for (const answer of ["partial", "complete"]) {
        const verdict = await review({ workerSessionId: "session-child-1", goal: "ship", answer });
        assert.deepEqual(verdict, { verdict: "completed" });
      }
      assert.deepEqual(keys, ["goal-review:session-child-1", "goal-review:session-child-1"]);
      assert.ok(runIds.every((id) => id?.startsWith("goal-review-")) && runIds[0] !== runIds[1],
        "each review cycle keeps its own run identity");
    });
  });

  it("writes the journal with the default profile and its own cache identity", async () => {
    await withDir("kou-journal-cache-", async (dir) => {
      const keys: Array<string | undefined> = [];
      const used: string[] = [];
      const model = new MockLanguageModelV3({
        doStream: async () => ({ stream: textStream("Reported work") }),
        doGenerate: async () => { throw new Error("no generate"); },
      });
      const journal = createJournal({
        base: { dataDir: dir, memoryOpts: {} } as never,
        models: {
          resolveModel: (ctx?: { sessionId?: string }) => ({ model: ctx?.sessionId === undefined ? "test/default" : "test/session", fallback: "", modelError: undefined, observe: undefined }),
          createProviderFor: (id: string) => {
            used.push(id);
            keys.push(currentProviderSessionKey());
            return { model: model as unknown as LanguageModel };
          },
        } as never,
      });
      await journal.enqueueJournal([{
        role: "user",
        content: "Worked on the cache",
        at: new Date().toISOString(),
      }]);
      assert.deepEqual(keys, ["journal:kou"]);
      assert.deepEqual(used, ["test/default"]);
    });
  });
});
