// How the prompt is assembled: which sections each role and toolset receives, never their wording.
// Also the progress line and the frozen prompt's variants.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as communication from "./prompt/communication.js";
import { IDENTITY } from "./prompt/identity.js";
import { CLOSING_STANCE, OUTSIDE_CONTENT, PRIVATE_INFORMATION, WHEN_THEY_SAY_NO, YOURS_TO_DECIDE } from "./prompt/judgment.js";
import * as runs from "./prompt/runs.js";
import { SECTIONS } from "./prompt/sections.js";
import * as toolTexts from "./prompt/tools.js";
import * as work from "./prompt/work.js";
import { buildToolPreview, formatToolProgress, isSilentToolProgress, toolEmoji } from "./tool-preview.js";
import { getFrozenSystem } from "./system.js";
import { buildSkillsIndex, buildSystemPrompt, loadMemorySnapshot } from "../memory/loader.js";
import { createSession } from "../session/sessions.js";
import { withDir } from "../testing/tmp.js";

const CHAT_TOOLS = [
  "read", "write", "edit", "bash", "process_manage", "search_files", "search_history", "browser", "vault", "computer", "codemode",
  "memory", "manual", "record", "skill", "todo", "routine", "sessions", "delegate_task", "clarify", "widget", "call", "speak", "send_message",
];
const RUN_TOOLS = CHAT_TOOLS.filter((name) => name !== "clarify" && name !== "send_message");
const PROFILE = { soul: "SOUL", user: "", memory: "" };

function expectSections(prompt: string, present: readonly string[], absent: readonly string[]): void {
  for (const text of present) assert.ok(prompt.includes(text), `missing: ${text.slice(0, 60)}`);
  for (const text of absent) assert.ok(!prompt.includes(text), `unexpected: ${text.slice(0, 60)}`);
}

describe("the prompt sections", () => {
  const prompts = {
    chat: buildSystemPrompt({ ...PROFILE, channel: "push", tools: CHAT_TOOLS }),
    routine: buildSystemPrompt({ ...PROFILE, channel: "routine", tools: [...RUN_TOOLS, "send_message"] }),
    review: buildSystemPrompt({ ...PROFILE, channel: "todo-review", tools: [...RUN_TOOLS, "send_message"] }),
    dreaming: buildSystemPrompt({ ...PROFILE, channel: "dreaming", tools: RUN_TOOLS }),
    subagent: buildSystemPrompt({ ...PROFILE, channel: "routine-subagent", tools: RUN_TOOLS }),
  };
  const { chat, routine, review, dreaming, subagent } = prompts;

  it("opens every role with the same bytes, including the limits, and names only its own run", () => {
    const base = (prompt: string): string => prompt.slice(0, prompt.indexOf("# This run"));
    expectSections(base(chat), [IDENTITY, WHEN_THEY_SAY_NO, YOURS_TO_DECIDE, PRIVATE_INFORMATION, OUTSIDE_CONTENT], []);
    const own = {
      chat: runs.THIS_RUN_CHAT, routine: runs.THIS_RUN_ROUTINE, review: runs.THIS_RUN_TASK_REVIEW,
      dreaming: runs.THIS_RUN_DREAMING, subagent: runs.THIS_RUN_SUBAGENT,
    };
    for (const [name, prompt] of Object.entries(prompts)) {
      assert.equal(base(prompt), base(chat), name);
      expectSections(prompt, [own[name as keyof typeof own]], Object.values(own).filter((text) => text !== own[name as keyof typeof own]));
      assert.ok(prompt.trimEnd().endsWith(CLOSING_STANCE), name);
    }
  });

  it("gives each role the communication it can use", () => {
    const voice = [communication.WRITE_LIKE_THEM, communication.WRITE_LIKE_A_HUMAN, communication.RESULT_NOT_PROCESS];
    const delivery = [
      communication.WHAT_REACHES_THEM, communication.MESSAGE_LENGTH, communication.CHOOSING_THE_FORMAT, communication.AUDIO,
      communication.WIDGETS, communication.SENDING_FILES, communication.MESSAGE_REPLY_REACT, communication.ASKING,
    ];
    expectSections(chat, [...voice, ...delivery, communication.WRITING_FOR_THEM, work.INITIATIVE], [runs.WHAT_A_NOTICE_SAYS]);
    for (const notice of [routine, review, dreaming]) {
      expectSections(notice, [...voice, runs.WHAT_A_NOTICE_SAYS, communication.WRITING_FOR_THEM], [...delivery, work.INITIATIVE]);
    }
    expectSections(subagent, [], [...voice, ...delivery, runs.WHAT_A_NOTICE_SAYS, communication.WRITING_FOR_THEM, work.REACHING_THEM]);
  });

  it("explains a capability only to the runs that have it, and explains it once", () => {
    const textOnly = buildSystemPrompt({ ...PROFILE, channel: "push", tools: ["send_message"] });
    expectSections(textOnly, [communication.WHAT_REACHES_THEM], [...Object.values(toolTexts), communication.AUDIO, communication.WIDGETS, communication.CALLS]);
    for (const prompt of [routine, dreaming]) expectSections(prompt, [toolTexts.ROUTINES, toolTexts.NOTIFICATION_INTAKES], []);
    for (const prompt of [review, subagent]) expectSections(prompt, [], [toolTexts.ROUTINES, toolTexts.NOTIFICATION_INTAKES]);
    for (const [name, prompt] of Object.entries(prompts)) {
      const headings: string[] = prompt.match(/^#{1,2} .+$/gm) ?? [];
      assert.deepEqual(headings.filter((heading, i) => headings.indexOf(heading) !== i), [], name);
    }
  });

  it("leaves no written section out of the table", () => {
    const used = new Set(SECTIONS.map(({ text }) => text));
    for (const [name, text] of Object.entries({ ...communication, ...runs, ...toolTexts, ...work })) assert.ok(used.has(text), name);
  });

  it("lists the skills only for a run that can load them", () => {
    const skillsIndex = buildSkillsIndex([{ name: "orders", description: "Check live orders and verify fulfillment." }]);
    const profile = { ...PROFILE, skillsIndex, channel: "routine" };
    assert.match(buildSystemPrompt({ ...profile, tools: ["skill", "todo"] }), /<available_skills>\n- orders: Check live orders/);
    assert.doesNotMatch(buildSystemPrompt({ ...profile, tools: ["todo"] }), /<available_skills>/);
  });

  it("names the two memory folders", () => {
    const text = buildSystemPrompt({ ...PROFILE, channel: "push", tools: ["memory"], memoryDir: "/memory", profileDir: "/profile" });
    assert.match(text, /`\/profile`[\s\S]+`\/memory`/);
  });

  it("empties the personality file nobody edited and keeps the one they wrote", () =>
    withDir("kou-soul-", async (dir) => {
      const soul = join(dir, "profiles", "default", "SOUL.md");
      await mkdir(join(dir, "profiles", "default"), { recursive: true });
      const shipped = await readFile(new URL("../testing/fixtures/soul-0.2.0.md", import.meta.url), "utf-8");
      await writeFile(soul, shipped.replace(/\r?\n/g, "\r\n"), "utf-8");
      assert.equal((await loadMemorySnapshot(dir)).soul.content, "");
      assert.equal(await readFile(soul, "utf-8"), "");
      const edited = `${shipped}\nTalk like a pirate.\n`;
      await writeFile(soul, edited, "utf-8");
      assert.equal((await loadMemorySnapshot(dir)).soul.content, edited);
      assert.equal(await readFile(soul, "utf-8"), edited);
    }));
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
