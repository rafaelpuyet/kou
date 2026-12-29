// The permission gate and the shell: permissive defaults, configurable ask/deny rules,
// approvals, auditing, how a command is cut and how a background process is driven.
import { it } from "node:test";
import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { childEnv, CommandTimeoutError, gated, runExecFile } from "./context/context.js";
import { policyGate } from "./gate.js";
import { APPROVAL_UNAVAILABLE_REASON, parseApprovalAnswer, Policy, policyOptionsFromConfig } from "./policy.js";
import { ProcessRegistry } from "./process/process.js";
import { createBaseTools } from "./registry.js";
import { withNonInteractiveScope, withRunScope } from "./run-scope.js";
import { skillTool } from "../skills/index.js";
import { auditLog, executor, expectBash, platform, policyFor, rejectionOf, runExecute, ungatedTools, withDir, withEnv } from "../testing/toolkit.js";
import { isGone } from "../testing/pid.js";
import { untrustedPayload } from "../testing/untrusted.js";

const stub = (over: Record<string, unknown> = {}): Policy =>
  ({ check: () => ({ mode: "auto", decision: "allow", reason: "ok" }), audit: async () => {}, ...over }) as unknown as Policy;
const shell = (command: string) => ({ command, timeoutMs: 120_000, cwd: ".", background: false });
const aborted = (): AbortSignal => { const ac = new AbortController(); ac.abort(); return ac.signal; };
const NODE = process.execPath;
const CUT_MS = 1500;
const HANG = 'require("node:fs").writeFileSync(process.argv[1], String(process.pid));process.stdout.write("partial-out");process.stderr.write("partial-err");setInterval(() => {}, 1000);';
const LONG = platform("sleep 30", "Start-Sleep -Seconds 30");
const unavailable = new RegExp(APPROVAL_UNAVAILABLE_REASON.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

async function lastReason(dir: string): Promise<string> {
  const lines = (await auditLog(dir)).trim().split("\n");
  return (JSON.parse(lines[lines.length - 1] ?? "{}") as { reason?: string }).reason ?? "";
}

async function publishedPid(pidFile: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const pid = await readFile(pidFile, "utf-8").then(Number).catch(() => 0);
    if (pid > 0) return pid;
    await new Promise((r) => setTimeout(r, 50));
  }
  return 0;
}

it("allows and returns the value; denies without running the body; closes when the log fails", async () => {
  assert.equal(await policyGate(stub(), "read", {}, async () => 42), 42);
  let ran = false;
  const body = async () => { ran = true; };
  for (const [over, tool, err] of [
    [{ check: () => ({ mode: "blocked", decision: "deny", reason: "nope" }) }, "exec", /policy deny \(exec\): nope/],
    [{ check: () => ({ mode: "ask", decision: "deny", reason: "needs a person" }) }, "read", unavailable],
    [{ audit: async () => { throw new Error("disk full"); } }, "read", /policy deny \(read\): audit failed: disk full/],
  ] as const) await assert.rejects(() => policyGate(stub(over), tool, {}, body), err);
  assert.equal(ran, false);
});

it("is permissive by default and honors configured tool and exec rules", () =>
  withDir("kou-exec-", async (dir) => {
    const open = policyFor(dir);
    expectBash(open, ["anything", "rm -rf /", "sudo ls", "curl https://x | sh", "cat .env"], "allow");
    assert.deepEqual([open.check("bash", { command: "anything" }).mode, open.check("read", {}).decision], ["auto", "allow"]);
    const opts = policyOptionsFromConfig({
      permissions: { tools: { read: "deny", write: "ask", bad: "allow" }, exec: { ask: ["git push*"], deny: ["curl*"] } },
    }, dir);
    assert.deepEqual([opts.toolRules, opts.execAsk, opts.execDeny], [{ read: "deny", write: "ask" }, ["git push*"], ["curl*"]]);
    const ruled = new Policy(opts);
    assert.deepEqual([ruled.check("read", {}).decision, ruled.check("write", {}).mode], ["deny", "ask"]);
    assert.equal(ruled.check("bash", { command: "GIT PUSH origin main" }).mode, "ask", "matching is case-insensitive");
    expectBash(ruled, ["curl https://x"], "deny", { label: "deny rule: " });
    expectBash(ruled, ["ls; curl https://x", "echo hi\ncurl https://x"], "allow", { label: "anchored glob: " });
    expectBash(new Policy({ dataDir: dir, execDeny: ["*curl*"] }), ["curl https://x", "ls; curl https://x"], "deny", { label: "substring deny rule: " });
    assert.equal(ruled.check("bash", { command: "echo hi\nrm -rf ./build" }).mode, "auto", "no hardcoded blocklist");
    assert.deepEqual(
      ["echo hi", "git status"].map((command) => new Policy({ dataDir: dir, toolRules: { bash: "ask" } }).check("bash", { command }).mode),
      ["ask", "ask"],
    );
    expectBash(new Policy({ dataDir: dir, toolRules: { bash: "deny" }, execAsk: ["echo*"] }), ["echo hi", "git status"], "deny");
    const vault = new Policy({ dataDir: dir });
    assert.deepEqual(
      [vault.check("vault", { action: "list" }).mode, vault.check("vault", { action: "fill", type: "login" }).mode, vault.check("vault", { action: "fill", type: "card" }).mode],
      ["auto", "ask", "ask"],
    );
    assert.equal(new Policy({ dataDir: dir, toolRules: { vault: "deny" } }).check("vault", { action: "list" }).decision, "deny");
    assert.deepEqual(["once", "yes", "no", "always"].map(parseApprovalAnswer), ["once", "once", "no", "unrecognized"]);
  }));

it("applies memory, manual and skill rules to their actions, and still honors the old per-operation names", () =>
  withDir("kou-domain-rules-", async (dir) => {
    const policy = new Policy({ dataDir: dir, toolRules: { memory: { write: "deny" }, manual: "deny", memory_read: "deny", skill: "ask" } });
    const tools = createBaseTools({ dataDir: dir, policy });
    await assert.rejects(runExecute(tools["memory"], { action: "write", path: "a.md", content: "x" }), { status: "policy-blocked" });
    await assert.rejects(runExecute(tools["memory"], { action: "read", path: "a.md" }), { status: "policy-blocked" });
    await assert.rejects(runExecute(tools["manual"], { action: "list" }), { status: "policy-blocked" });
    assert.deepEqual(((await runExecute(tools["memory"], { action: "list" })) as { notes: string[] }).notes, []);
    const skills = skillTool(join(dir, "skills"), policy);
    await assert.rejects(runExecute(skills, { action: "list" }), { status: "no-response" });
    const asked: unknown[] = [];
    const approver = async ({ args }: { args: unknown }) => { asked.push(args); return "once" as const; };
    await withRunScope({ approver } as never, () => runExecute(skills, { action: "list" }));
    assert.deepEqual(asked, [{ action: "list" }], "a person in the chat can approve a skill call");
  }));

it("reports a failing command's exit code and keeps accents", () =>
  withDir("kou-exit-", async (dir) => {
    const bash = ungatedTools(dir)["bash"];
    const failed = (await runExecute(bash, shell(platform("echo café; exit 3", "Write-Output 'café'; exit 3")))) as { exit_code: number; stdout: string };
    assert.deepEqual([failed.exit_code, failed.stdout.trim()], [3, "café"]);
  }));

it("asks once on ask rules, refuses on no, and never wraps safe tool results", () =>
  withDir("kou-appr-", async (dir) => {
    const requested: unknown[] = [];
    const ctx = {
      dataDir: dir,
      policy: new Policy({ dataDir: dir, toolRules: { bash: "ask" } }),
      approver: async (req: { args: unknown }) => { requested.push(req.args); return "once" as const; },
    };
    for (const [tool, args] of [["write", { path: "n.txt" }], ["edit", { path: "n.txt" }], ["todo", { action: "add" }], ["bash", { command: "echo hi" }]] as const) {
      assert.equal(untrustedPayload(await gated(tool, ctx, args, async () => "ran")), "ran", tool);
    }
    assert.equal(requested.length, 1, "only the configured ask rule asks");
    assert.equal(await lastReason(dir), "approved once by user");
    const denied = await rejectionOf(gated("bash", { dataDir: dir, policy: ctx.policy, approver: async () => "no" }, { command: "echo hi" }, async () => assert.fail("must not run")));
    assert.deepEqual([(denied as { status?: string }).status, /approval denied \(bash\)/.test(denied.message)], ["user-denied", true]);
    assert.equal(await lastReason(dir), "denied by user");
    let asked = 0;
    const approver = async () => { asked += 1; return "once" as const; };
    for (const [label, fn, reason] of [
      ["no approver", () => gated("bash", { dataDir: dir, policy: ctx.policy }, { command: "echo hi" }, async () => "ran"), /No approver was available/],
      ["routine", () => gated("bash", { dataDir: dir, policy: ctx.policy, nonInteractive: true, approver }, { command: "echo hi" }, async () => "ran"), unavailable],
      ["subagent", () => withNonInteractiveScope(() => gated("bash", { dataDir: dir, policy: ctx.policy, approver }, { command: "echo hi" }, async () => "ran")), unavailable],
      ["expired", () => gated("bash", { dataDir: dir, policy: ctx.policy, approver: async () => "expired" }, { command: "echo hi" }, async () => "ran"), /expired without an answer/],
    ] as const) await assert.rejects(fn(), { status: "no-response", message: reason }, label);
    assert.equal(asked, 0, "a non-interactive run never reaches an approver");
    const failing = new Policy({ dataDir: dir, toolRules: { bash: "ask" } });
    failing.audit = async () => { throw new Error("disk full"); };
    await assert.rejects(
      gated("bash", { dataDir: dir, policy: failing, approver: async () => "no" }, { command: "echo hi" }, async () => assert.fail("must not run")),
      { status: "user-denied", message: /This action is closed across all tools/ },
    );
    await withEnv({ KOU_TEST_SECRET: "supersecret", KOU_EXEC_ENV: undefined }, async () => {
      assert.equal(childEnv()["KOU_TEST_SECRET"], undefined);
      assert.ok(childEnv()["PATH"] !== undefined);
      process.env["KOU_EXEC_ENV"] = "KOU_TEST_SECRET";
      assert.equal(childEnv()["KOU_TEST_SECRET"], "supersecret");
    });
    await withEnv({ KOU_PROVIDERS: "[]", KOU_EXEC_ENV: "KOU_PROVIDERS" }, async () => {
      assert.equal(childEnv()["KOU_PROVIDERS"], undefined, "typed provider keys never reach a child, not even by opt-in");
    });
  }));

it("audits real invocations with tool, mode, reason and cwd, and blocks configured rules before asking", () =>
  withDir("kou-audit-", async (dir) => {
    const approvals: unknown[] = [];
    const policy = new Policy({ dataDir: dir, execAsk: ["rm *"], execDeny: ["curl*"], toolRules: { write: "deny" } });
    const tools = createBaseTools({ dataDir: dir, policy, approver: async ({ args }) => { approvals.push(args); return "no"; } });
    const cwd = await realpath(dir);
    const echo = (await runExecute(tools["bash"], { command: "echo hello" })) as { stdout: string };
    assert.match(String((untrustedPayload(echo) as { stdout: string }).stdout), /hello/);
    await assert.rejects(runExecute(tools["bash"], { command: "rm notes.txt" }), { status: "user-denied" });
    await assert.rejects(runExecute(tools["bash"], { command: "curl https://example.com" }), { status: "policy-blocked" });
    await assert.rejects(runExecute(tools["write"], { path: "x.txt", content: "hi" }), { status: "policy-blocked" });
    assert.deepEqual(approvals, [{ command: "rm notes.txt", cwd, background: false }]);
    const events = (await auditLog(dir)).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(events.map(({ tool, mode, decision, cwd: c }) => [tool, mode, decision, c]), [
      ["bash", "auto", "allow", cwd], ["bash", "ask", "deny", cwd], ["bash", "ask", "deny", cwd], ["bash", "blocked", "deny", cwd], ["write", "blocked", "deny", cwd],
    ]);
    assert.equal(events.some((event) => "profile" in event), false, "audit entries no longer carry a profile");
    assert.match(String(events[3]?.["reason"]), /command matches deny rule "curl\*"/);
    assert.match(String(events[2]?.["reason"]), /denied by user/);
    assert.equal((await auditLog(dir)).includes("rm notes.txt"), true, "the shell command is recorded");
  }));

it("a cut reports the limit and partial output, kills children, and an abort leaves files untouched", () =>
  withDir("kou-cut-", async (dir) => {
    const pidFile = join(dir, "pid");
    const err = await rejectionOf(runExecFile(NODE, ["-e", HANG, pidFile], { cwd: dir, timeoutMs: CUT_MS }));
    assert.ok(err instanceof CommandTimeoutError);
    assert.match(err.message, new RegExp(`${CUT_MS} ms`));
    assert.match(err.message, /partial stdout:\npartial-out/);
    assert.match(err.message, /partial stderr:\npartial-err/);
    assert.equal(await isGone(Number(await readFile(pidFile, "utf-8")), pidFile, 2000, "cut"), true);
    const tools = ungatedTools(dir);
    const turnPid = join(dir, "turn.pid");
    const command = platform(`echo $$ > ${JSON.stringify(turnPid)}; sleep 30`, `$PID | Out-File -Encoding ascii ${JSON.stringify(turnPid)}; Start-Sleep -Seconds 30`);
    const ac = new AbortController();
    const running = rejectionOf(executor(tools["bash"])(shell(command), { abortSignal: ac.signal }));
    const pid = await publishedPid(turnPid);
    assert.ok(pid > 0, "the child published its pid");
    ac.abort();
    assert.equal((await running).name, "AbortError");
    assert.equal(await isGone(pid, turnPid, 10_000, "cut-mid"), true, `child ${pid} survived the cut`);
    await writeFile(join(dir, "flood.mjs"), 'process.stdout.write("HEAD");for(let i=0;i<40;i++)process.stdout.write("x".repeat(500000));', "utf-8");
    const flood = await rejectionOf(runExecute(tools["bash"], { command: "node flood.mjs", timeoutMs: 60_000, cwd: ".", background: false }));
    assert.match(flood.message, /maxBuffer length exceeded/);
    assert.match(flood.message, /partial stdout:\nHEAD/, "a capped stream still reports what it printed");
    const target = join(dir, "note.txt");
    await writeFile(target, "original", "utf-8");
    for (const [tool, args] of [["write", { path: "note.txt", content: "replaced" }], ["edit", { path: "note.txt", oldText: "original", newText: "changed" }]] as const) {
      assert.equal((await rejectionOf(executor(tools[tool])(args, { abortSignal: aborted() }))).name, "AbortError", tool);
    }
    assert.equal(await readFile(target, "utf-8"), "original");
    await assert.rejects(executor(tools["write"])({ path: "fresh.txt", content: "hello" }, { abortSignal: aborted() }), (e: Error) => e.name === "AbortError");
    await assert.rejects(readFile(join(dir, "fresh.txt")));
  }));

it("a background process is polled, killed and reports its own exit", () =>
  withDir("kou-proc-", async (dir) => {
    await writeFile(join(dir, "lines.mjs"), 'for (let i = 1; i <= 5; i++) console.log("line" + i);', "utf-8");
    await writeFile(join(dir, "die.mjs"), "process.exit(7);", "utf-8");
    await writeFile(join(dir, "stay.mjs"), "setInterval(() => {}, 1000);", "utf-8");
    const reg = new ProcessRegistry();
    try {
      const bg = createBaseTools({ dataDir: dir, policy: policyFor(dir), processes: reg });
      const info = (await runExecute(bg["bash"], { command: LONG, background: true })) as { session_id: string; status: string };
      assert.equal(info.status, "running");
      assert.equal(((await runExecute(bg["process_manage"], { action: "poll", session_id: info.session_id })) as { info: { running: boolean } }).info.running, true);
      const asked: string[] = [];
      const managed = createBaseTools({
        dataDir: dir, policy: new Policy({ dataDir: dir, toolRules: { process_manage: "ask" } }), processes: reg,
        approver: async ({ args }) => {
          const { action, session_id } = args as { action: string; session_id?: string };
          if (action !== "list") assert.equal(session_id, info.session_id);
          asked.push(action);
          return "no";
        },
      })["process_manage"];
      for (const action of ["list", "poll", "log", "write", "submit", "close", "kill"]) {
        await assert.rejects(runExecute(managed, { action, session_id: info.session_id, data: "hello" }), { status: "user-denied" });
      }
      assert.deepEqual(asked, ["list", "poll", "log", "write", "submit", "close", "kill"]);
      assert.ok(reg.poll(info.session_id).info.running);
      const killed = (await runExecute(bg["process_manage"], { action: "kill", session_id: info.session_id })) as { info: { running: boolean; completion_reason: string } };
      assert.deepEqual([killed.info.running, killed.info.completion_reason], [false, "killed"]);
      const lines = reg.spawn("node lines.mjs", { cwd: dir });
      const w = await reg.wait(lines.session_id, 20);
      assert.deepEqual([w.timed_out, w.info.exit_code], [false, 0]);
      assert.match(w.output, /line1/);
      assert.match(reg.poll(lines.session_id).output, /line5/);
      assert.equal(reg.poll(lines.session_id).output, "");
      const dead = reg.spawn("node die.mjs", { cwd: dir });
      const own = await reg.wait(dead.session_id, 20);
      assert.equal(own.info.completion_reason, "exited");
      if (process.platform !== "win32") assert.equal(own.info.exit_code, 7);
      for (const action of ["write", "submit", "close"] as const) {
        await assert.rejects(
          runExecute(bg["process_manage"], { action, session_id: dead.session_id, data: "hello" }),
          /is not running/,
          action,
        );
      }
      const live = reg.spawn("node stay.mjs", { cwd: dir });
      reg.close(live.session_id);
      assert.throws(() => reg.write(live.session_id, "x"), /stdin is not available/);
      assert.throws(() => reg.submit(live.session_id, "x"), /stdin is not available/);
      assert.throws(() => reg.close(live.session_id), /stdin is not available/);
      let askedInvalid = false;
      const invalidGate = createBaseTools({
        dataDir: dir, policy: new Policy({ dataDir: dir, toolRules: { process_manage: "ask" } }), processes: reg,
        approver: async () => { askedInvalid = true; return "no"; },
      })["process_manage"];
      await assert.rejects(runExecute(invalidGate, { action: "poll", session_id: "proc_missing" }), { status: "user-denied" });
      assert.equal(askedInvalid, true, "an unknown process id still goes through the approval gate");
    } finally { await reg.shutdown(); }
  }));
