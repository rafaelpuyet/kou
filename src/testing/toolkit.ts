// Shared fixtures for the tool-flow suites: tool execution, policy-aware tool
// sets, a temporary environment, and the child-process/vault doubles the flows
// need. One world assembled once instead of once per case.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { LanguageModel } from "ai";
import type { Page } from "patchright";
import { BrowserSession } from "../tools/browser/browser.js";
import { BrowserHandoffHub } from "../tools/browser/browser-handoff.js";
import { ComputerController } from "../tools/computer/index.js";
import { createBaseTools } from "../tools/registry.js";
import { createVaultTool } from "../tools/vault.js";
import type { SendRef } from "../tools/send-message.js";
import { Policy } from "../tools/policy.js";
import { ProcessRegistry } from "../tools/process/process.js";
import type { setupRoutine } from "../app/routine/routine.js";
import type { Policy as PolicyType } from "../tools/policy.js";
import type { PreApprover, ToolContext } from "../tools/context/context.js";
import { collectRawFields } from "../vault/detector.js";
import type { RawField } from "../vault/detector.js";
import { inspectField } from "../vault/locate.js";
import { addCredential } from "../vault/store.js";
import { createRoutineJobTool } from "../routine/tool.js";
import { defineRoutineJob } from "../routine/jobs.js";
import { routineJobsFile } from "../routine/store.js";
import type { RoutineJobRecord } from "../routine/store.js";
import type { RoutineRunnerDeps } from "../routine/runner.js";
import type { Schedule } from "../routine/registry.js";
import { withCatalog, withDir } from "./tmp.js";

export { withCatalog, withDir };
export { untrustedPayload } from "./untrusted.js";
export { withVaultKey } from "./vault.js";
export type { TranscriptMessage } from "../session/store.js";
export type { Incoming } from "../gateway/channel.js";

export type Tools = Record<string, unknown>;
export interface ExecOptions {
  abortSignal?: AbortSignal;
}
export type Executable = (args: unknown, options?: ExecOptions) => Promise<unknown>;
export const IS_WIN = process.platform === "win32";

/** The command that does the same thing on the running OS. */
export function platform(unix: string, win: string): string {
  return IS_WIN ? win : unix;
}

export function executor(tool: unknown): Executable {
  const exec = (tool as { execute?: unknown }).execute;
  if (typeof exec !== "function") throw new Error("tool without execute");
  return exec as Executable;
}

export function runExecute(tool: unknown, args: unknown, options?: ExecOptions): Promise<unknown> {
  return executor(tool)(args, options);
}

export function policyFor(dir: string): PolicyType {
  return new Policy({ dataDir: dir });
}

/** A skill with the frontmatter and the four required sections. */
export const SAMPLE_SKILL =
  "---\nname: ops\ndescription: Operational checks for the scheduled task.\nversion: 0.1.0\n---\n\n" +
  "## When-to-Use\nWhen the scheduled run checks the backlog.\n\n## Procedure\n1. Read the TODO.\n2. Report.\n\n" +
  "## Pitfalls\nDo not invent data.\n\n## Verification\nRe-read the result.\n";

/** A minimal animated WebP (VP8X + ANIM chunks) the vision guard must refuse. */
export function animatedWebp(): Buffer {
  const chunk = (tag: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32LE(data.length, 0);
    return Buffer.concat([Buffer.from(tag, "latin1"), len, data]);
  };
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), chunk("VP8X", Buffer.alloc(10)), chunk("ANIM", Buffer.alloc(6))]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length, 0);
  return Buffer.concat([Buffer.from("RIFF", "latin1"), size, body]);
}

export function sendRef(sent: string[]): SendRef {
  return { fn: async (text: string) => { sent.push(text); }, used: false, silent: false };
}

export function baseTools(ctx: ToolContext): Tools {
  return createBaseTools(ctx) as Tools;
}

/** A context where everything the policy can decide is allowed. */
export function allowTools(dir: string, extra: Partial<ToolContext> = {}): Tools {
  return baseTools({
    dataDir: dir,
    policy: new Policy({ dataDir: dir }),
    ...extra,
  });
}

/** A context that skips the gate entirely (the wiring itself is tested apart). */
export function ungatedTools(dir: string, extra: Partial<ToolContext> = {}): Tools {
  const tools = baseTools({ dataDir: dir, policy: new Policy({ dataDir: dir }), ungated: true, ...extra });
  // Flow suites still name each verb; the public registry exposes one tool with actions.
  const aliases: Record<string, [string, string]> = {
    memory_search: ["memory", "search"], memory_list: ["memory", "list"], memory_read: ["memory", "read"],
    memory_write: ["memory", "write"], memory_move: ["memory", "move"], memory_delete: ["memory", "delete"],
    manual_search: ["manual", "search"], manual_list: ["manual", "list"], manual_read: ["manual", "read"],
    manual_write: ["manual", "write"], manual_move: ["manual", "move"], manual_delete: ["manual", "delete"],
  };
  for (const [alias, [parent, action]] of Object.entries(aliases)) {
    if (tools[parent] === undefined) continue;
    tools[alias] = { execute: (args: unknown) => runExecute(tools[parent], { action, ...(args as object) }) };
  }
  return tools;
}

/** Every command in the table must get this verdict; a mismatch names the command. */
export function expectBash(
  policy: PolicyType,
  commands: readonly string[],
  decision: "allow" | "deny",
  opts: { label?: string } = {},
): void {
  for (const command of commands) {
    const label = `${opts.label ?? ""}${command}`;
    assert.equal(policy.check("bash", { command }).decision, decision, label);
  }
}

export function auditLog(dir: string): Promise<string> {
  return readFile(join(dir, "events", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf-8");
}

/** Sets env vars for the duration of `fn`, then restores the previous values. */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const before = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error("the call should have been cut");
}

export async function until(pred: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await new Promise((res) => setTimeout(res, 10));
}

// --- browser and vault doubles ---------------------------------------------

export function rawField(overrides: Partial<RawField> = {}): RawField {
  return {
    selector: "#field",
    tag: "input",
    type: "text",
    autocomplete: "",
    name: "",
    id: "",
    placeholder: "",
    pattern: "",
    options: [],
    maxLength: -1,
    form: 0,
    ...overrides,
  };
}

export const LOGIN_FIELDS: RawField[] = [
  rawField({ selector: "#user", type: "email", name: "email" }),
  rawField({ selector: "#pass", type: "password", name: "password" }),
];

export const CARD_FIELDS: RawField[] = [
  rawField({ selector: "#cc", autocomplete: "cc-number" }),
  rawField({ selector: "#exp", tag: "select", name: "expmonth", options: [{ value: "06", label: "June" }] }),
  rawField({ selector: "#cvv", name: "cvv" }),
];

export function fakePage(raw: RawField[], url = "https://google.com"): Page {
  const page = {
    url: () => url,
    frames: () => [page],
    parentFrame: () => null,
    waitForLoadState: async () => undefined,
    evaluate: async (fn: unknown) => (fn === collectRawFields ? raw : undefined),
    $: async () => {
      let value = "";
      const set = async (next: string) => { value = next; };
      return {
        evaluate: async (fn: unknown) => (fn === inspectField ? { shown: true, sends: [] } : true),
        fill: set, type: set, selectOption: set, inputValue: async () => value,
      };
    },
  };
  return page as unknown as Page;
}

export function fakeSession(url: string, raw: RawField[] = LOGIN_FIELDS): BrowserSession {
  return {
    openUrl: () => url,
    ranCode: () => false,
    closeScriptedPopups: async () => undefined,
    registerProtection: () => undefined,
    extract: async () => ({ url, title: "page", text: "" }),
    getPage: async () => fakePage(raw, url),
  } as unknown as BrowserSession;
}

export function vaultCtx(dir: string, approver?: PreApprover): ToolContext {
  return { dataDir: dir, policy: policyFor(dir), ...(approver !== undefined ? { approver } : {}) };
}

export async function runVault(
  ctx: ToolContext,
  session: BrowserSession,
  input: unknown,
): Promise<Record<string, unknown>> {
  return (await executor(createVaultTool(ctx, session))(input, {})) as Record<string, unknown>;
}

export async function seedLogin(dir: string, domain = "google.com", password = "s3cret"): Promise<string> {
  const created = await addCredential(dir, {
    type: "login",
    title: "Personal",
    identifier: "me@example.com",
    password,
    domain,
  });
  return created.id;
}

export async function seedCard(dir: string): Promise<string> {
  const created = await addCredential(dir, {
    type: "card",
    title: "Visa",
    number: "4111111111111111",
    month: 6,
    year: 2027,
    cvv: "123",
  });
  return created.id;
}


// --- routine fixtures -------------------------------------------------------

export const ROUTINE_SCHEDULE: Schedule = { kind: "interval", ms: 60_000 };
export const ROUTINE_PROMPT = "Self-contained long test task.";

/** A persisted routine record with valid defaults. */
export function routineRecord(over: Partial<RoutineJobRecord> = {}): RoutineJobRecord {
  const base = defineRoutineJob({
    name: "watchdog",
    schedule: ROUTINE_SCHEDULE,
    prompt: ROUTINE_PROMPT,
    ...over,
  });
  return { ...base, paused: false, createdAt: "t", updatedAt: "t", ...over };
}

export function routineTool(dir: string, over: Record<string, unknown> = {}): unknown {
  return createRoutineJobTool({ dataDir: dir, mainModel: "primary-x", workdirRoot: dir, ...over });
}

export async function runTool(tool: unknown, args: unknown): Promise<Record<string, unknown>> {
  return (await runExecute(tool, args)) as Record<string, unknown>;
}

/** Writes jobs.json directly (creating the folder) to exercise the loader. */
export async function writeJobs(dir: string, data: unknown): Promise<void> {
  const path = routineJobsFile(dir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === "string" ? data : JSON.stringify(data), "utf-8");
}

export interface RoutineRig {
  deps: RoutineRunnerDeps;
  notes: string[];
  prompts: string[];
}

/** Runner dependencies whose script, model and notifications are recorded. */
export function routineDeps(dir: string, over: Partial<RoutineRunnerDeps> = {}): RoutineRig {
  const notes: string[] = [];
  const prompts: string[] = [];
  const deps: RoutineRunnerDeps = {
    dataDir: dir,
    agentId: "kou",
    mainModel: "primary-x",
    workdirRoot: dir,
    policy: policyFor(dir),
    readSkill: async (name) => ({ name, content: `guide ${name}` }),
    runScript: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    execute: async (_job, message) => {
      prompts.push(message);
      return "all good";
    },
    notify: async (text) => {
      notes.push(text);
    },
    ...over,
  };
  return { deps, notes, prompts };
}

/** App-level boot dependencies for `setupRoutine`, with no real channel or model. */
export function routineSetupDeps(dir: string, over: Record<string, unknown> = {}): Parameters<typeof setupRoutine>[0] {
  const browser = new BrowserSession();
  const base = {
    dataDir: dir,
    policy: policyFor(dir),
    processes: new ProcessRegistry(),
    browser,
    browserHandoff: new BrowserHandoffHub(browser),
    computer: new ComputerController(),
    memoryLimits: { user: 1375, memory: 2200 },
    skillsDirs: [],
    routineExecRef: {},
    routineSyncRef: {},
    mcpCatalog: () => [],
    forkFn: async () => ({ text: "", finishReason: "stop" }),
    createProviderFor: (m: string) => ({ kind: "openai-compatible" as const, model: m as unknown as LanguageModel, provider: "test", modelId: m, baseURL: "" }),
    getModel: () => "test/model",
    getModelError: () => undefined,
    rawConfig: {},
    channels: [],
    profileName: "default",
    memoryDir: "memory",
  };
  return { ...base, ...over } as unknown as Parameters<typeof setupRoutine>[0];
}
