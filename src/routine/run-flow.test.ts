// Running routines by flow: waking, locking and recovery, output, delivery and the cut.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SAMPLE_SKILL, routineRecord, routineSetupDeps, runTool, until, untrustedPayload, withDir } from "../testing/toolkit.js";
import type { McpCatalogEntry } from "../mcp/tools.js";
import { activityPathFor, localDate } from "../memory/journal.js";
import { readConversation } from "../session/conversation.js";
import { appendMessages, defaultSessionId, loadTranscript } from "../session/index.js";
import { setupRoutine } from "../app/routine/routine.js";
import { CHAT_SESSION_ID, EPHEMERAL_SESSION_ID } from "../app/config.js";
import { RoutineRegistry } from "./registry.js";
import { readExecutions } from "./executions.js";
import { loadRoutineJobs, saveRoutineJobs } from "./store.js";
import { SILENT_TOKEN } from "../tools/send-message.js";
import { createTodoTool } from "../tools/todo/todo.js";
import { activeRoutineSession, saveRoutineSession } from "./sessions.js";

describe("waking and running", () => {
  it("carries one follow-up in plain text from chat through two routines without leaking private context", () =>
    withDir("kou-routine-todo-", async (dir) => {
      const intake = "check-documents", processor = "process-documents";
      await saveRoutineJobs(dir, [routineRecord({ name: intake, prompt: "Check incoming documents." }), routineRecord({ name: processor, prompt: "Process available documents." })]);
      const chatTodo = createTodoTool({ dataDir: dir });
      const pending = await runTool(chatTodo, { action: "add", title: "Obtain approval document", content: "Look for the incoming approval on source record 42." });
      const stock = await runTool(chatTodo, { action: "add", title: "Check weekly stock" });
      const observed: string[] = [], delivered: string[] = [];
      let arrived = false, routineToolInstance: unknown;
      const routine = await setupRoutine(routineSetupDeps(dir, {
        channels: [{ name: "push", receive: () => undefined, send: async ({ text }: { text: string }) => { delivered.push(text); } }],
        runOnce: (async (opts: { messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
          routineToolInstance = opts.tools["routine"];
          const assignment = String(opts.messages[0]?.content), name = assignment.includes("Check incoming") ? intake : processor;
          assert.ok(assignment.includes(`Name: "${name}"`));
          const todo = opts.tools["todo"], { items } = await runTool(todo, { action: "list" });
          const ownAction = name === intake ? "Look for the incoming approval" : "File the approved document";
          let item: { id: string; updatedAt: string } | undefined;
          for (const candidate of items as Array<{ id: string }>) {
            const detail = (await runTool(todo, { action: "get", id: candidate.id })).item as { id: string; content?: string; updatedAt: string } | undefined;
            if (detail?.content?.startsWith(ownAction)) { item = detail; break; }
          }
          if (item === undefined) {
            assert.equal((await runTool(opts.tools["routine"], { action: "log", name, status: "success", summary: "Nothing to do yet." })).ok, true);
            return { text: SILENT_TOKEN };
          }
          assert.equal(item.id, pending["created"]);
          observed.push(name);
          if (name === intake && arrived) {
            assert.equal((await runTool(todo, { action: "update", id: item.id, content: "File the approved document for source record 42.", expectedUpdatedAt: item.updatedAt }))["ok"], true);
            assert.match(String((await runTool(chatTodo, { action: "delete", id: item.id, expectedUpdatedAt: item.updatedAt }))["error"]), /Read the current item/);
            const report = { action: "log", name, status: "success", summary: "Approval 42 received. Filing pending." }, context = "Approval 42 is ready for filing.";
            assert.deepEqual([(await runTool(opts.tools["routine"], { ...report, context })).ok, (await runTool(opts.tools["routine"], report)).ok], [false, true]);
            assert.equal((await runTool(opts.tools["send_message"], { text: SILENT_TOKEN, context })).silent, true);
            return { text: "This fallback must stay private." };
          }
          if (name === processor) assert.equal((await runTool(todo, { action: "delete", id: item.id, expectedUpdatedAt: item.updatedAt, resolution: "Verified and closed." }))["ok"], true);
          assert.equal((await runTool(opts.tools["routine"], { action: "log", name, status: "success", summary: name === processor ? "Approved document filed." : "No approval document arrived yet." })).ok, true);
          return { text: SILENT_TOKEN };
        }) as never,
      }));
      try {
        const run = async (name: string) => assert.equal((await routine.runNow(name)).ok, true);
        await run(processor);
        assert.equal((await runTool(routineToolInstance, { action: "run", name: intake }))["output"], SILENT_TOKEN);
        await run(intake);
        arrived = true;
        await run(intake); await run(intake); await run(processor); await run(processor);
        assert.deepEqual(observed, [intake, intake, intake, processor]);
        const privateNotes = (await loadTranscript(dir, CHAT_SESSION_ID)).filter((m) => m.name === "routine");
        assert.deepEqual([privateNotes.length, /Private context.*Approval 42 is ready for filing/.test(privateNotes[0]!.content)], [1, true]);
        assert.deepEqual(readConversation(dir, CHAT_SESSION_ID, 20), []);
        const journal = await readFile(activityPathFor(dir, localDate(), { memoryDir: "memory" }), "utf8");
        assert.deepEqual([/Approval 42 received\. Filing pending\./.test(journal), /ready for filing/.test(journal)], [true, false]);
        assert.ok((await readExecutions(dir, 5, intake)).some((run) => run.summary === "Approval 42 received. Filing pending."));
        assert.deepEqual([delivered, ((await runTool(chatTodo, { action: "list" }))["items"] as Array<{ id: string }>).map(({ id }) => id)], [[], [stock["created"]]]);
      } finally { routine.stop(); }
    }));

  it("starts in a fresh session with its memory, skills and workplace, and runs a script, the model or both", () =>
    withDir("kou-run-fresh-", async (dir) => {
      const skillsDir = join(dir, "skills");
      await mkdir(join(skillsDir, "ops"), { recursive: true });
      await writeFile(join(skillsDir, "ops", "SKILL.md"), SAMPLE_SKILL, "utf-8");
      await mkdir(join(dir, "profiles", "default"), { recursive: true });
      await writeFile(join(dir, "profiles", "default", "USER.md"), "USER-SENTINEL\n", "utf-8");
      await writeFile(join(dir, "profiles", "default", "MEMORY.md"), "MEMORY-SENTINEL\n", "utf-8");
      await appendMessages(dir, CHAT_SESSION_ID, [{ role: "user", content: "HISTORY-SENTINEL" }]);
      const jobs = [
        { name: "script-only", prompt: "", script: "echo SCRIPT-ONLY", noAgent: true },
        { name: "mixed", prompt: "Mixed task.", script: "echo MIXED-DATA", skills: ["ops"] },
        { name: "model-only", prompt: "Send the weekly report." },
        { name: "one-time", schedule: { kind: "once" as const, runAt: "2099-01-01T12:00:00Z" }, prompt: "Send the morning message: Good morning." },
      ];
      await saveRoutineJobs(dir, jobs.map((j) => routineRecord(j)));
      const calls: Array<{ system: string; messages: Array<{ content: string }>; tools: Record<string, unknown> }> = [];
      const delivered: string[] = [], externalCatalog: McpCatalogEntry[] = [];
      const cwd = process.cwd();
      process.chdir(dir);
      const routine = await setupRoutine(routineSetupDeps(dir, {
        skillsDirs: [skillsDir, join(cwd, "skills")], mcpCatalog: () => externalCatalog,
        channels: [{ name: "push", receive: () => undefined, send: async (o: { text: string }) => { delivered.push(o.text); } }],
        runOnce: (async (opts: { system?: string; messages?: Array<{ content: unknown }>; tools?: Record<string, unknown> }) => {
          calls.push({ system: opts.system ?? "", messages: (opts.messages ?? []) as Array<{ content: string }>, tools: opts.tools ?? {} });
          const prompt = String(opts.messages?.[0]?.content ?? ""), name = prompt.includes("Mixed task.") ? "mixed" : prompt.includes("morning message") ? "one-time" : "model-only";
          const log = (summary: string) => runTool(opts.tools?.["routine"], { action: "log", name, status: "success", summary });
          if (name === "mixed") {
            await log("Mixed case closed.");
            await runTool(opts.tools?.["send_message"], { text: "agent-out", context: "Mixed case closed." });
            return { text: "" };
          }
          assert.deepEqual(untrustedPayload(await runTool(opts.tools?.["codemode"], { action: "run", code: `return await tools.srv.check_status({});` })), { ok: true, output: { changes: [] } });
          const text = name === "one-time" ? "Good morning." : "Weekly report: no changes.";
          await log(text);
          return { text };
        }) as never,
      }));
      try {
        // Connect after setup, as a slow MCP server does: codemode reads the live catalog.
        externalCatalog.push({ server: "srv", tool: "check_status", name: "srv.check_status", originalServer: "srv", originalTool: "check_status", inputSchema: { type: "object", properties: {} }, readOnly: false, call: async () => ({ changes: [] }) });
        for (const job of jobs) assert.equal((await routine.runNow(job.name)).ok, true, job.name);
        assert.equal(calls.length, 3, "the script-only job never spends the model");
        const manual = await runTool(calls[0]?.tools["routine"], { action: "run", name: "model-only" });
        assert.deepEqual([manual["ok"], manual["output"]], [true, "Weekly report: no changes."]);
        const { history } = await runTool(calls[0]?.tools["routine"], { action: "get_state", name: "model-only" }) as { history: Array<{ result: string }> };
        assert.deepEqual(history.map((run) => run.result), ["returned", "delivered"]);
        assert.equal((await readExecutions(dir, 1, "model-only"))[0]?.sessionId, defaultSessionId(dir));
        assert.match(calls.at(-1)?.messages[0]?.content ?? "", /Your final response goes back to the agent that ran this routine/);
      } finally { routine.stop(); process.chdir(cwd); }
      for (const c of calls) {
        assert.deepEqual(
          [c.messages.length, /## What the person already saw\n[\s\S]*\] user: HISTORY-SENTINEL/.test(c.messages[0]?.content ?? ""), typeof c.tools["skill"], Object.hasOwn(c.tools, "clarify"), typeof c.tools["codemode"]],
          [1, true, "object", false, "object"],
        );
        assert.deepEqual([/USER-SENTINEL/.test(c.system), /MEMORY-SENTINEL/.test(c.system), /- ops: /.test(c.system)], [true, true, true]);
      }
      assert.match(calls.find((c) => c.messages[0]?.content.includes("MIXED-DATA"))?.messages[0]?.content ?? "", /## Skill: ops[\s\S]*When-to-Use/);
      assert.deepEqual(await loadTranscript(dir, EPHEMERAL_SESSION_ID), []);
      const mirrors = (await loadTranscript(dir, CHAT_SESSION_ID)).filter((m) => m.content.startsWith("[routine:"));
      assert.equal(mirrors.filter((m) => m.content.includes("Mixed case closed.")).length, 1);
      assert.deepEqual(delivered.sort(), ["Good morning.", "SCRIPT-ONLY", "Weekly report: no changes.", "agent-out"]);
    }));
});

describe("the lock", () => {
  it("does not repeat a completed one-shot and leaves a replacement one-shot at its new time", () =>
    withDir("kou-routine-finished-", async (dir) => {
      const completed = routineRecord({ name: "finished", prompt: "Send report", schedule: { kind: "once", runAt: "2020-01-01T00:00:00.000Z" } });
      const old = routineRecord({ name: "edited", prompt: "Send obsolete report", schedule: { kind: "once", runAt: "2020-01-01T00:00:00.000Z" } });
      const replacement = routineRecord({ ...old, prompt: "Send revised report", updatedAt: "edited", schedule: { kind: "once", runAt: "2099-01-01T00:00:00.000Z" } });
      await saveRoutineJobs(dir, [completed, replacement]);
      saveRoutineSession(dir, { id: "routine-finished", job: "finished", phase: "complete", definition: completed });
      saveRoutineSession(dir, { id: "old-run", job: "edited", phase: "output", origin: "scheduled", definition: old, output: "Obsolete report" });
      const delivered: string[] = [];
      const routine = await setupRoutine(routineSetupDeps(dir, {
        channels: [{ name: "push", receive: () => undefined, send: async ({ text }: { text: string }) => { delivered.push(text); } }],
        runOnce: (async ({ messages, tools }: { messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
          assert.match(String(messages[0]?.content), /Send revised report/);
          assert.equal((await runTool(tools["routine"], { action: "log", name: "edited", status: "success", summary: "Revised report" })).ok, true);
          return { text: "Revised report" };
        }) as never,
      }));
      try {
        assert.equal(activeRoutineSession(dir, "edited"), undefined);
        await routine.tickOnce();
        assert.deepEqual([delivered, (await loadRoutineJobs(dir)).some((item) => item.name === "finished")], [[], false]);
        assert.deepEqual((await loadRoutineJobs(dir)).find(({ name }) => name === "edited")?.schedule, replacement.schedule);
        assert.equal((await routine.runNow("edited")).ok, true);
        assert.deepEqual(delivered, ["Revised report"]);
      } finally { routine.stop(); }
    }));

  it("recovers interrupted manual runs without re-running their script and keeps their jobs intact", () =>
    withDir("kou-routine-manual-", async (dir) => {
      const later = routineRecord({ name: "later", prompt: "Send report", schedule: { kind: "once", runAt: "2099-01-01T00:00:00.000Z" } });
      const paused = { ...routineRecord({ name: "paused-manual", prompt: "Send the manual report" }), paused: true };
      const scriptJob = { ...routineRecord({ name: "script-manual", prompt: "Use the script output", script: "throw new Error('must not run')" }), paused: true };
      await saveRoutineJobs(dir, [later, paused, scriptJob]);
      saveRoutineSession(dir, { id: "routine-manual", job: "later", phase: "new", origin: "manual", definition: later });
      saveRoutineSession(dir, { id: "routine-manual-paused", job: "paused-manual", phase: "new", origin: "manual", definition: paused });
      saveRoutineSession(dir, { id: "routine-manual-script", job: "script-manual", phase: "script_running", origin: "manual", definition: scriptJob });
      const delivered: string[] = [], prompts = new Map<string, string>();
      const routine = await setupRoutine(routineSetupDeps(dir, {
        channels: [{ name: "push", receive: () => undefined, send: async ({ text }: { text: string }) => { delivered.push(text); } }],
        runOnce: async ({ messages, tools }: { messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
          const prompt = String(messages[0]?.content ?? ""), name = String(prompt.match(/Name: "([^"]+)"/)?.[1]);
          prompts.set(name, prompt);
          const summary = name === "later" ? "Manual report preview" : name === "paused-manual" ? "Paused manual report" : "Script recovery";
          assert.equal((await runTool(tools["routine"], { action: "log", name, status: "success", summary })).ok, true);
          return { text: summary };
        },
      }));
      try {
        await until(() => [later, paused, scriptJob].every((job) => activeRoutineSession(dir, job.name ?? "") === undefined), 3_000);
        assert.deepEqual(delivered, []);
        assert.match(prompts.get("later") ?? "", /back to the agent that ran this routine/);
        assert.match(prompts.get("script-manual") ?? "", /effects are unknown/);
        const recovered = ["Manual report preview", "Paused manual report", "Script recovery"];
        let transcript = "";
        for (const deadline = Date.now() + 3_000; Date.now() < deadline;) {
          transcript = (await loadTranscript(dir, CHAT_SESSION_ID)).map((m) => m.content).join("\n");
          if (recovered.every((text) => transcript.includes(`Recovered manual result: ${text}`))) break;
          await new Promise((res) => setTimeout(res, 10));
        }
        for (const text of recovered) assert.match(transcript, new RegExp(`Recovered manual result: ${text}`));
        assert.deepEqual(
          [routine.listStatus().some((item) => item.name === "later"), routine.listStatus().some((item) => item.name === "paused-manual"), (await loadRoutineJobs(dir)).find((item) => item.name === "paused-manual")?.paused, (await loadRoutineJobs(dir)).some((item) => item.name === "later")],
          [true, false, true, true],
        );
      } finally { routine.stop(); }
    }));

  it("keeps a failed one-shot and resumes it when the model returns after restart", () =>
    withDir("kou-routine-model-recovery-", async (dir) => {
      const job = routineRecord({ name: "once-model", prompt: "Send the report", schedule: { kind: "once", runAt: "2099-01-01T12:00:00Z" } });
      await saveRoutineJobs(dir, [job]);
      const first = await setupRoutine(routineSetupDeps(dir, { getModelError: () => "No model configured" }));
      try {
        assert.deepEqual([(await first.runNow("once-model")).skipped, activeRoutineSession(dir, "once-model") !== undefined, (await loadRoutineJobs(dir)).some((item) => item.name === "once-model")], [true, true, true]);
      } finally { first.stop(); }
      const delivered: string[] = [];
      const restarted = await setupRoutine(routineSetupDeps(dir, {
        getModelError: () => undefined, channels: [{ name: "push", receive: () => undefined, send: async (out: { text: string }) => { delivered.push(out.text); } }],
        runOnce: (async ({ tools }: { tools: Record<string, unknown> }) => {
          assert.equal((await runTool(tools["routine"], { action: "log", name: "once-model", status: "success", summary: "Recovered report" })).ok, true);
          return { text: "Recovered report" };
        }) as never,
      }));
      try {
        await until(() => restarted.listStatus().every((item) => item.name !== "once-model"));
        for (let attempt = 0; attempt < 100 && (await loadRoutineJobs(dir)).some((item) => item.name === "once-model"); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual([delivered, activeRoutineSession(dir, "once-model"), (await loadRoutineJobs(dir)).some((item) => item.name === "once-model")], [["Recovered report"], undefined, false]);
      } finally { restarted.stop(); }
    }));

  it("recovers interrupted tool, script and delivery without replaying the uncertain operation", () =>
    withDir("kou-routine-recovery-", async (dir) => {
      const jobs = [
        routineRecord({ name: "tool-recovery", prompt: "Check the report" }),
        routineRecord({ name: "script-recovery", prompt: "Check the script", script: "throw 'must not run'" }),
        routineRecord({ name: "delivery-recovery", prompt: "Deliver the report" }),
      ];
      await saveRoutineJobs(dir, jobs);
      saveRoutineSession(dir, { id: "routine-tool", job: "tool-recovery", phase: "model", userMessage: "Check the report", messages: [{ role: "user", content: "Check the report" }], calls: [{ id: "call-1", name: "write", input: { path: "report.txt" } }] });
      saveRoutineSession(dir, { id: "routine-script", job: "script-recovery", phase: "script_running" });
      saveRoutineSession(dir, { id: "routine-delivery", job: "delivery-recovery", phase: "delivering", userMessage: "Deliver the report", output: "Earlier result", messages: [{ role: "user", content: "Deliver the report" }] });
      const requests: string[] = [], delivered: string[] = [];
      const routine = await setupRoutine(routineSetupDeps(dir, {
        channels: [{ name: "push", receive: () => undefined, send: async (out: { text: string }) => { delivered.push(out.text); } }],
        runOnce: (async (opts: { messages: unknown[]; tools?: Record<string, unknown> }) => {
          const request = JSON.stringify(opts.messages);
          requests.push(request);
          const name = request.includes("Check the script") ? "script-recovery" : request.includes("Deliver the report") ? "delivery-recovery" : "tool-recovery";
          assert.equal((await runTool(opts.tools?.["routine"], { action: "log", name, status: "success", summary: "Recovered." })).ok, true);
          return { text: request.includes("previous delivery may have completed") ? SILENT_TOKEN : "Recovered" };
        }) as never,
      }));
      try {
        await routine.drain();
        assert.ok(jobs.every((job) => activeRoutineSession(dir, job.name ?? "") === undefined));
        assert.equal(requests.length, 3);
        assert.ok(requests.some((request) => request.includes("effect is unknown") && request.includes("report.txt")));
        assert.ok(requests.some((request) => request.includes("script was running") && request.includes("Do not run it again blindly")));
        assert.ok(requests.some((request) => request.includes("previous delivery may have completed")));
        assert.deepEqual(delivered, ["Recovered", "Recovered"]);
      } finally { routine.stop(); }
    }));

  it("lets later ticks start unrelated work and drains a slow run before shutdown", () =>
    withDir("kou-slow-clock-", async (dataDir) => {
      const registry = new RoutineRegistry({ dataDir });
      const once = { kind: "once", runAt: new Date(0).toISOString() } as const;
      let finish!: () => void;
      const slow = new Promise<void>((resolve) => { finish = resolve; });
      const seen: string[] = [];
      registry.register("slow", once, async () => { seen.push("started"); await slow; seen.push("finished"); });
      registry.start();
      const first = registry.tickOnce();
      try {
        await until(() => seen.length === 1);
        registry.register("fast", once, () => { seen.push("fast"); });
        await registry.tickOnce();
        registry.stop();
        const drained = registry.drain().then(() => seen.push("drained"));
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(seen, ["started", "fast"]);
        finish();
        await drained;
        assert.deepEqual(seen, ["started", "fast", "finished", "drained"]);
      } finally {
        registry.stop();
        finish();
        await first;
      }
    }));

  it("never runs the same routine twice at once and skips the tick that arrives while it runs", async () => {
    let runs = 0, release: () => void = () => undefined;
    const registry = new RoutineRegistry();
    registry.register("slow", { kind: "interval", ms: 1 }, async () => { runs += 1; await new Promise<void>((res) => { release = res; }); });
    registry.start();
    const first = registry.runNow("slow");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await registry.runNow("slow")).skipped, true);
    await registry.tickOnce();
    assert.equal(runs, 1, "the tick did not start it again");
    release();
    assert.equal((await first).ok, true);
    registry.stop();
  });
});

