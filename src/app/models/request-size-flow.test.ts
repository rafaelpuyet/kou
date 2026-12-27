// Long work with screenshots: every request, the summary included, stays under the size providers
// accept, the recent images stay, and a stricter provider is answered with one smaller request.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { it } from "node:test";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { defaults } from "../../config/schema.js";
import { normalizeModelProfiles } from "../../llm/model-profiles.js";
import { withDir, withEnv } from "../../testing/toolkit.js";
import { createHandleTurn } from "../turn/turn.js";
import { createModelsSubsystem } from "./app-models.js";

const MIB = 1024 * 1024;
const SHOT = new Uint8Array(9 * MIB);

interface Sent { bytes: number; images: number; text: string; messages: string[]; summary: boolean; refused: boolean }

/** One turn that takes `shots` screenshots against a provider that refuses bodies over `limit`. */
async function screenshots(shots: number, limit: number) {
  const sent: Sent[] = [];
  let taken = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }));
    const body = String(init?.body);
    const payload = JSON.parse(body) as { messages: unknown[]; tool_choice?: string };
    const summary = payload.tool_choice === "none";
    const refused = body.length > limit;
    sent.push({
      bytes: body.length, images: body.split("data:image/png").length - 1, summary, refused,
      text: body.replace(/base64,[A-Za-z0-9+/=]+/g, ""),
      messages: payload.messages.map((message) => createHash("sha1").update(JSON.stringify(message)).digest("hex")),
    });
    if (refused) return new Response(JSON.stringify({ error: { message: `Request bodies must be at most ${limit} bytes.` } }), { status: 400 });
    const more = !summary && taken < shots;
    const delta = more
      ? { tool_calls: [{ index: 0, id: `c${taken}`, type: "function", function: { name: "shot", arguments: "{}" } }] }
      : { content: summary ? "# Goal\nCheck the pages" : "All pages checked" };
    const tokens = taken === shots - 1 ? 290_000 : 1_000;
    const line = JSON.stringify({
      id: "r", created: 1, model: "m", choices: [{ delta, finish_reason: more ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: tokens, completion_tokens: 1, total_tokens: tokens + 1 },
    });
    return new Response(`data: ${line}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    return await withEnv({ PROVIDER: "localprobe", BASE_URL: "http://provider.test/v1", API_KEY: "test-key", KOU_MAX_CONTINUATIONS: "1" }, () =>
      withDir("kou-request-size-", async (dir) => {
        const config = { ...defaults, dataDir: dir, modelProfiles: normalizeModelProfiles({
          default: { name: "Default", primary: { provider: "localprobe", model: "m" }, fallback: null },
        }) };
        const models = createModelsSubsystem({ config, dataDir: dir });
        const shot = tool({
          description: "Takes a screenshot", inputSchema: z.object({}), execute: async () => ({ shot: (taken += 1) }),
          toModelOutput: ({ output }) => ({ type: "content", value: [{
            type: "file", data: { type: "data", data: SHOT }, mediaType: "image/png", filename: join(dir, `shot-${output.shot}.png`),
          }] }),
        });
        const reply = await createHandleTurn({
          config, dataDir: dir, skillsDirs: [], memoryLimits: { user: 1375, memory: 2200 }, systemChannel: "test",
          tools: { shot } as unknown as ToolSet, createProviderFor: models.createProviderFor, resolveModel: (ctx) => models.resolveModel(ctx),
        })("Check every page", { user: "me", signal: new AbortController().signal });
        return { reply: reply.text, sent, taken };
      }));
  } finally {
    globalThis.fetch = original;
  }
}

it("keeps a long run with screenshots under the size limit without rewriting the prefix on every step", async () => {
  const { reply, sent, taken } = await screenshots(6, 64 * MIB);
  assert.equal(reply, "All pages checked");
  assert.equal(taken, 6, "no tool runs twice");
  assert.equal(sent.some((request) => request.refused), false);
  assert.ok(sent.every((request) => request.bytes < 45 * MIB), "there is room to spare under the provider's limit");
  assert.ok(sent.some((request) => request.summary), "the summary goes through too");
  const last = sent.filter((request) => !request.summary)[5]!;
  assert.equal(last.images, 2, "the recent screenshots are still there");
  assert.match(last.text, /older image removed[^"]*shot-1\.png/, "an old one leaves its path to read it again");
  assert.doesNotMatch(last.text, /removed[^"]*shot-5\.png/);
  const steps = sent.slice(0, 6);
  const rewrites = steps.filter((step, i) => i > 0 && steps[i - 1]!.messages.some((hash, at) => step.messages[at] !== hash));
  assert.equal(rewrites.length, 1, "the cached prefix changes only when old images leave");
});

it("answers a stricter provider with one smaller request and stays under it afterwards", async () => {
  const { reply, sent, taken } = await screenshots(4, 20 * MIB);
  assert.equal(reply, "All pages checked");
  assert.equal(taken, 4, "no tool runs twice");
  assert.equal(sent.filter((request) => request.refused).length, 1);
  assert.ok(sent.at(-1)!.images <= 1);
});
