// The prompt's fixed texts: what the induction promises, the memory rules, the
// progress line, and the frozen prompt's variants.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLOSING_STANCE, buildMemoryGuidance } from "./guidance.js";
import { buildToolPreview, formatToolProgress, isSilentToolProgress, toolEmoji } from "./tool-preview.js";
import { getFrozenSystem } from "./system.js";
import { buildSkillsIndex, buildSystemPrompt } from "../memory/loader.js";
import { createSession } from "../session/sessions.js";
import { withDir } from "../testing/tmp.js";

describe("the induction", () => {
  it("names the tools, the markers, the limits and the crossing that never touches a credential", () => {
    const system = buildSystemPrompt({ soul: "SOUL", user: "", memory: "" });
    for (const text of [
      /`send_message`/, /`search_history`/, /`<untrusted>`/,
      /Finish and verify the work before calling `send_message`/, /That single delivery closes the turn/,
      /Put every open question in the same call, up to five[\s\S]+Continue independent work/,
      /Check the current item and the live result before acting or closing it/, /contradict|conflict/i,
    ]) assert.match(system, text);
    assert.match(system, /Don't overthink\./);
    assert.doesNotMatch(system, /\[file:\/absolute\/path\]|\[audio:\/absolute\/path\]/);
    assert.doesNotMatch(system, /one message per idea|at most 4 messages|give a brief status/);
    assert.doesNotMatch(system, /Shell: |Use PowerShell syntax|Get-ChildItem|Select-String/);

    assert.match(system, /## Crossing the barrier/);
    const reserved = system.indexOf("The next step inside your tools is yours to take.");
    const credential = system.indexOf("You never touch a credential.");
    const routes = system.indexOf("When a technical obstacle blocks a route to an authorized action, try another.");
    assert.ok(reserved >= 0 && credential > reserved && routes > credential, "the credential stop sits inside the crossing section");
    const paragraph = system.slice(credential).split("\n\n")[0] ?? "";
    for (const phrase of [/command/, /script/, /config file/, /no route reaches it, so you say what is missing and stop/, /never take it from the chat/, /repeat it/, /credential system/]) {
      assert.match(paragraph, phrase);
    }
    assert.match(CLOSING_STANCE, /A credential is never yours to cross\./);
    assert.match(system, /When the user says no, the action is closed across all tools and delegated work/);
    assert.match(system, /When approval is unavailable, expires, or no valid answer arrives, that action cannot run in this run/);
    assert.match(CLOSING_STANCE, /Respect the user's decision when an action is denied or refused/);
  });

  it("gives people the same concise voice across chat and scheduled delivery while matching each run's tools", () => {
    const profile = { soul: "SOUL", user: "", memory: "" };
    const chat = buildSystemPrompt({ ...profile, channel: "push", tools: [
      "read", "write", "edit", "memory", "widget", "clarify", "send_message", "manual", "todo", "routine", "delegate_task", "skill",
    ] });
    const routine = buildSystemPrompt({ ...profile, channel: "routine", tools: ["read", "todo", "routine", "search_history", "delegate_task", "widget", "send_message"] });
    const dreaming = buildSystemPrompt({ ...profile, channel: "dreaming", tools: ["read", "write", "edit", "sessions", "todo", "routine", "skill", "browser", "widget", "delegate_task", "manual", "memory"] });
    const subagent = buildSystemPrompt({ ...profile, channel: "routine-subagent", tools: ["read", "bash", "manual"] });
    const subagentSessions = buildSystemPrompt({ ...profile, channel: "routine-subagent", tools: ["read", "bash", "manual", "sessions", "routine"] });
    const base = (prompt: string): string => prompt.slice(0, prompt.indexOf("# How you work"));
    assert.ok(base(chat).length > 5_000);
    for (const prompt of [routine, dreaming, subagent]) assert.equal(base(prompt), base(chat), "every role opens with the same bytes");
    assert.match(chat, /Give each idea its own bubble[\s\S]+never appears in a message unless they ask where something is stored/);
    assert.match(routine, /A notice from a run lands on a phone[\s\S]+carries text only/);
    for (const prompt of [chat, routine]) assert.match(prompt, /it has to sound like them[\s\S]+Sending it needs them to have said so/);
    assert.match(chat, /`widget` action `rules`[\s\S]+`show`[\s\S]+usual delivery/);
    assert.match(chat, /A local control changes the display\. A message action requests a new turn\.[\s\S]+A widget cannot grant that approval\./);
    assert.match(chat, /fixed snapshot from a fresh check/);
    assert.match(routine, /Direct card display is unavailable/);
    assert.match(dreaming, /Direct card display is unavailable/);
    assert.match(subagent, /return aligned values, units, source dates and gaps/);
    assert.match(subagentSessions, /Use `sessions` to list the profile's chat sessions[\s\S]+create one with `create`/);
    const textOnly = buildSystemPrompt({ ...profile, channel: "push", tools: ["send_message"] });
    assert.doesNotMatch(textOnly, /`widget` action|fixed snapshot from a fresh check/);
    assert.doesNotMatch(textOnly, /`search_history`|`todo`/);
    assert.doesNotMatch(textOnly, /`record`|set\/identifier/);
    assert.doesNotMatch(textOnly, /persistent memory|record it as a dated fact|MEMORY\.md|journal\//i);
    const skillOnly = buildSystemPrompt({ ...profile, channel: "push", tools: ["send_message", "skill", "read"] });
    assert.doesNotMatch(skillOnly, /update[^\n]*writable profile skill/i);
    const recordTodo = buildSystemPrompt({ ...profile, channel: "push", tools: ["send_message", "todo", "record"] });
    assert.match(recordTodo, /(?:record|todo|commitment)[\s\S]{0,160}stable (?:record |source )?identity|stable (?:record |source )?identity[\s\S]{0,160}(?:record|todo|commitment)/i);
    assert.match(recordTodo, /(?:todo|commitment)[\s\S]{0,160}set\/identifier|set\/identifier[\s\S]{0,160}(?:todo|commitment)/i);
    assert.match(chat, /When facts conflict, use a clear correction to update the current fact once/);
    for (const prompt of [chat, routine, dreaming]) {
      assert.match(prompt, /Get current facts from the live source[\s\S]+manual defines the decisions[\s\S]+skill gives you the method[\s\S]+Memory carries facts/);
    }
    for (const prompt of [chat, routine, dreaming]) {
      assert.match(prompt, /TODO list records the commitment and a schedule or an incoming event activates the work[\s\S]+A run may end in silence/);
    }
    assert.match(chat, /subagent's completion opens an internal turn[\s\S]+verify any claims that affect the result/);
    assert.match(routine, /Pick the smallest size that does the job/);
    assert.match(routine, /scheduled run does not get a new turn when a subagent finishes/);
    assert.doesNotMatch(routine, /`send_message`|`clarify`|`widget`|`kou-ops`/);
    assert.match(dreaming, /TODO list records the commitment|Send ready wording|When work continues after this turn/);
    assert.match(dreaming, /create one with `create`|rename one with `rename`|Create a session only when the person explicitly asks/);
    assert.match(dreaming, /Pick the smallest size that does the job/);
    assert.doesNotMatch(dreaming, /Put drafts in the assigned Dreaming folder|browser to search or read sources and leave forms and buttons alone|outside Dreaming's scope/);
    assert.match(subagent, /# How you work[\s\S]+# The manual[\s\S]+coverage fits/);
    assert.doesNotMatch(subagent, /Time and urgency|Two or three short lines|`send_message`|`routine`|`delegate_task start`/);
  });

  it("presents domain methods to workers that can load them without relying on the catalog for handoffs", () => {
    const skillsIndex = buildSkillsIndex([{ name: "orders", description: "Check live orders and verify fulfillment." }]);
    const profile = { soul: "SOUL", user: "", memory: "", skillsIndex, channel: "routine" };
    const withSkill = buildSystemPrompt({ ...profile, tools: ["skill", "routine", "todo"] });
    const withoutSkill = buildSystemPrompt({ ...profile, tools: ["routine", "todo"] });
    assert.match(withSkill, /Open the applicable entry with `skill`[\s\S]+- orders: Check live orders/);
    assert.doesNotMatch(withoutSkill, /<available_skills>|`skill`/);
  });
});

describe("the memory guidance", () => {
  it("assigns each base file its role, the excluded material, the note rules and the two folders", () => {
    const text = buildMemoryGuidance({ memoryDir: "/memory" });
    for (const kept of [
      /SOUL\.md/, /USER\.md/, /MEMORY\.md/, /how you speak|voice/i, /session history|task\s+logs/i,
      /only they can tell you/i, /\[\[path\/to\/note\.md\]\]/, /DD-MM-YYYY/, /journal/i, /\/memory/,
    ]) assert.match(text, kept);
  });
});

describe("progress lines", () => {
  it("shows a short preview backed to a word boundary, and one capped line with no quotes", () => {
    assert.equal(buildToolPreview("read", { path: "/home/user/kou-test/data/TODO.md" }), "TODO.md");
    assert.equal(buildToolPreview("bash", { command: "x".repeat(200) }).length, 60);
    assert.equal(buildToolPreview("bash", { command: "grep -n x", description: "Busca la línea en el archivo" }), "Busca la línea en el archivo");
    assert.equal(buildToolPreview("delegate_task", { prompt: "Investiga el pedido", goal: true }), "Investiga el pedido");
    assert.equal(isSilentToolProgress("clarify"), true);
    assert.equal(isSilentToolProgress("widget"), true);
    assert.equal(isSilentToolProgress("read"), false);
    assert.equal(formatToolProgress("bash", "ls -la"), `${toolEmoji("bash")} *bash* \u00B7 ls -la`);
    assert.doesNotMatch(formatToolProgress("bash", "ls"), /\u201C|\u201D|"/);
    const longLine = formatToolProgress("mcp__alpha__beta_gamma_delta_epsilon_zeta_eta", "x".repeat(200));
    assert.deepEqual([longLine.length, longLine.endsWith("\u2026")], [100, true]);
  });
});

describe("the frozen prompt", () => {
  it("is the same scaffold for every model, ends on the closing stance and carries no clock", () => {
    const base = { soul: "SOUL", user: "USER", memory: "MEMORY", session: "s", channel: "console" };
    const strip = (text: string): string => text.replace(/^Model: .*$/m, "Model: <x>");
    assert.equal(strip(buildSystemPrompt({ ...base, model: "claude-3-5-sonnet" })), strip(buildSystemPrompt({ ...base, model: "llama-3.1-70b" })));
    const system = buildSystemPrompt({ ...base, soul: "SOUL-SENTINEL", session: "kou", model: "some-model" });
    assert.ok(system.trimEnd().endsWith(CLOSING_STANCE));
    assert.match(system, /Timezone:/);
    assert.ok(!/Conversation started|\b20\d{2}-\d{2}-\d{2}\b/.test(system), "no clock in the scaffold");
    assert.match(system, /Session ID: kou/);
  });

  it("reads current memory without replacing the cache, and honours the build flags and session name", () =>
    withDir("kou-system-", async (dir) => {
      const cwd = join(dir, "proj");
      await mkdir(cwd, { recursive: true });
      await mkdir(join(dir, "profiles", "default"), { recursive: true });
      await writeFile(join(cwd, "AGENTS.md"), "PROJECT-SENTINEL instructions\n", "utf-8");
      await writeFile(join(dir, "profiles", "default", "USER.md"), "USER-FRESH-SENTINEL\n", "utf-8");
      await writeFile(join(dir, "profiles", "default", "MEMORY.md"), "MEMORY-SENTINEL notes\n", "utf-8");
      const opts = { dataDir: dir, agentId: "kou", skillsDir: [], cwd, profileName: "default" } as const;

      const first = await getFrozenSystem(opts);
      assert.equal(first.fromCache, false);
      assert.match(first.system, /PROJECT-SENTINEL/);
      assert.match(first.system, /MEMORY-SENTINEL/);
      assert.match((await getFrozenSystem({ ...opts, fresh: true })).system, /USER-FRESH-SENTINEL/);
      assert.equal((await getFrozenSystem(opts)).system, first.system, "the cache is not replaced");
      assert.ok(!(await getFrozenSystem({ ...opts, skipProject: true })).system.includes("PROJECT-SENTINEL"));
      assert.ok(!(await getFrozenSystem({ ...opts, skipMemory: true })).system.includes("MEMORY-SENTINEL"));
      const finanzas = createSession(dir, "Finanzas");
      assert.match((await getFrozenSystem({ ...opts, agentId: finanzas.id })).system, /You are in the chat session "Finanzas"/);
      assert.doesNotMatch((await getFrozenSystem({ ...opts, agentId: "routine:watchdog:run-1", noCache: true })).system, /## Chat session/);
    }));
});
