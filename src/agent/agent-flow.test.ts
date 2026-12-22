// The turn flow: the prompt is assembled from the profile's memory, the
// installed skills and the project, frozen per session, served from the cache
// until something that shapes it changes, and the turn's message rides on it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLOSING_STANCE } from "./guidance.js";
import { buildTurnPrompt } from "./prompt.js";
import { getFrozenSystem, invalidateFrozenSystem } from "./system.js";
import { withDir } from "../testing/tmp.js";

const SKILL =
  "---\nname: cooking\ndescription: Weekly recipes and menus.\nversion: 1.0.0\n---\n\n" +
  "## When-to-Use\nx\n\n## Procedure\nx\n\n## Pitfalls\nx\n\n## Verification\nx\n";

describe("a turn's prompt", () => {
  it("carries the profile, the skills, the project and the induction, and the frozen copy serves it until a shape changes", () =>
    withDir("kou-turn-", async (dir) => {
      const cwd = join(dir, "proj");
      const profile = join(dir, "profiles", "default");
      await mkdir(join(dir, "skills", "cooking"), { recursive: true });
      await mkdir(profile, { recursive: true });
      await mkdir(cwd, { recursive: true });
      await writeFile(join(profile, "SOUL.md"), "SOUL-SENTINEL\n", "utf-8");
      await writeFile(join(profile, "USER.md"), "USER-SENTINEL\n", "utf-8");
      await writeFile(join(profile, "MEMORY.md"), "MEMORY-SENTINEL\n", "utf-8");
      await writeFile(join(cwd, "AGENTS.md"), "PROJECT-SENTINEL\n", "utf-8");
      await writeFile(join(dir, "skills", "cooking", "SKILL.md"), SKILL, "utf-8");
      const opts = {
        dataDir: dir,
        agentId: "kou",
        skillsDir: join(dir, "skills"),
        cwd,
        profileName: "default",
        model: "gpt-4o",
        channel: "push",
        tools: ["send_message", "skill"],
      };

      const first = await getFrozenSystem(opts);
      assert.equal(first.fromCache, false);
      for (const marker of [
        "SOUL-SENTINEL", "USER-SENTINEL", "MEMORY-SENTINEL", "PROJECT-SENTINEL",
        "- cooking: Weekly recipes and menus.", "# How you work", "Session ID: kou", "Model: gpt-4o", "Platform: push",
      ]) {
        assert.ok(first.system.includes(marker), marker);
      }
      assert.match(first.system, /Write clearly and concisely, grouping one idea per short paragraph/);
      assert.ok(first.system.trimEnd().endsWith(CLOSING_STANCE), "the stance is the last thing read");

      const cached = await getFrozenSystem(opts);
      assert.deepEqual([cached.fromCache, cached.system], [true, first.system]);

      const { system, messages } = buildTurnPrompt({
        system: first.system,
        summary: "GOAL: reply PONG",
        history: [{ role: "assistant", content: "prior" }],
        userText: "hola",
        userWhen: "Tue Oct 7, 09:14 — 9h 40m since the last message with the user",
      });
      assert.ok(system.startsWith(first.system) && system.includes("GOAL: reply PONG"));
      assert.equal(messages.some((m) => m.role === "system"), false, "the summary never becomes a system role");
      assert.equal(messages.at(-1)?.content, "[Tue Oct 7, 09:14 — 9h 40m since the last message with the user] hola");

      invalidateFrozenSystem(dir, "kou");
      assert.equal((await getFrozenSystem(opts)).fromCache, false, "a compaction rebuilds");
      assert.equal((await getFrozenSystem({ ...opts, model: "other" })).fromCache, false, "a model change rebuilds");
      assert.equal((await getFrozenSystem(opts)).fromCache, true, "switching back serves the cached prompt");
      assert.equal((await getFrozenSystem({ ...opts, model: "other" })).fromCache, true, "the other model keeps its cached prompt");
      const call = await getFrozenSystem({ ...opts, channel: "call" });
      assert.match(call.system, /In speech, use natural spoken sentences/);
      assert.equal((await getFrozenSystem({ ...opts, channel: "call" })).fromCache, true);
      assert.equal((await getFrozenSystem({ ...opts, contextWindow: 32_000 })).fromCache, false);
      assert.equal((await getFrozenSystem({ ...opts, contextWindow: 32_000 })).fromCache, true);
      invalidateFrozenSystem(dir, "kou");
      for (const variant of [opts, { ...opts, model: "other" }, { ...opts, channel: "call" }, { ...opts, contextWindow: 32_000 }]) {
        assert.equal((await getFrozenSystem(variant)).fromCache, false, "agent invalidation clears every cached variant");
      }
    }));

  it("attaches supported media parts to the user message", () => {
    const image = new Uint8Array([1, 2, 3]);
    const audio = new Uint8Array([4, 5]);
    const { messages } = buildTurnPrompt({
      system: "sys",
      summary: "",
      history: [],
      userText: "mira",
      userWhen: "Tue Oct 7, 09:14",
      userMedia: [
        { type: "file", data: { type: "data", data: image }, mediaType: "image/png", filename: "pic.png" },
        { type: "file", data: { type: "data", data: audio }, mediaType: "audio/wav", filename: "voice.wav" },
      ],
    });
    const content = messages.at(-1)?.content;
    assert.ok(Array.isArray(content));
    assert.deepEqual(content[0], { type: "text", text: "[Tue Oct 7, 09:14] mira" });
    assert.deepEqual(content[1], {
      type: "file",
      data: { type: "data", data: image },
      mediaType: "image/png",
      filename: "pic.png",
    });
    assert.deepEqual(content[2], {
      type: "file",
      data: { type: "data", data: audio },
      mediaType: "audio/wav",
      filename: "voice.wav",
    });
    assert.equal(buildTurnPrompt({ system: "sys", summary: "", history: [], userText: "hola", userWhen: "now" }).messages.at(-1)?.content, "[now] hola");
  });
});
