// Live permission and model-profile settings edited from the desktop app: validated,
// persisted atomically into kou.config.json preserving every other key, and applied to the
// running instance without restarting.
import { existsSync, readFileSync, statSync } from "node:fs";
import { DecisionModelSchema } from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { writeFileAtomicSync } from "../../atomic.js";
import {
  normalizeToolRule,
  policyOptionsFromConfig,
  type ActionRule,
  type Policy,
  type ToolRule,
} from "../../tools/policy.js";
import type { ToolRegistry } from "../../tools/registry.js";
import { toolActions } from "../../tools/actions.js";
import {
  findModelProfileId,
  modelProfilesSnapshot as listProfiles,
  modelProfilesToConfig,
  parseModelProfilesPatch,
  type ModelProfile,
  type ModelProfiles,
} from "../../llm/model-profiles.js";
import type { DecisionModel } from "../../llm/decision-model.js";

export interface PermissionsSnapshot {
  tools: Array<{
    name: string;
    actions: string[];
    default: ActionRule;
    rules: Record<string, ActionRule>;
  }>;
  exec: { ask: string[]; deny: string[] };
}

export interface ModelProfilesSnapshot {
  profiles: ModelProfile[];
}

export interface LivePermissionsOptions {
  policy: Policy;
  registry: ToolRegistry;
  configPath: string;
}

export interface LiveModelProfilesOptions {
  configPath: string;
  list: () => ModelProfiles;
  replace: (profiles: ModelProfiles) => void | Promise<void>;
  /** True while a session or routine still references the profile id. */
  inUse?: (id: string) => boolean | Promise<boolean>;
}

export interface LiveDecisionModelOptions {
  configPath: string;
  read: () => DecisionModel;
  replace: (model: DecisionModel) => void;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfigObject(path: string): Record<string, unknown> {
  if (!existsSync(path) || !statSync(path).isFile()) return {};
  const raw = readFileSync(path, "utf-8");
  if (raw.trim() === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error(`${path} is not a valid configuration object`);
  return parsed;
}

function writeConfigObject(path: string, value: Record<string, unknown>): void {
  writeFileAtomicSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function describeToolRule(
  name: string,
  rule: ToolRule | undefined,
  actions: string[],
): PermissionsSnapshot["tools"][number] {
  if (rule === undefined) return { name, actions, default: "auto", rules: {} };
  if (typeof rule === "string") return { name, actions, default: rule, rules: {} };
  const rules: Record<string, ActionRule> = {};
  for (const [key, value] of Object.entries(rule)) {
    if (key !== "*") rules[key] = value;
  }
  let def: ActionRule = rule["*"] ?? "auto";
  if (actions.length === 0 && rule["*"] === undefined) {
    const keys = Object.keys(rule);
    if (keys.length === 1) {
      const only = keys[0] as string;
      def = rule[only] ?? "auto";
      delete rules[only];
    }
  }
  return { name, actions, default: def, rules };
}

export function permissionsSnapshot(opts: LivePermissionsOptions): PermissionsSnapshot {
  const rules = opts.policy.rulesSnapshot();
  const ruleNames = Object.keys(rules.toolRules);
  const names = new Set<string>([...opts.registry.list(), ...ruleNames]);
  const tools = [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => describeToolRule(name, opts.policy.effectiveToolRule(name), toolActions(name)));
  return {
    tools,
    exec: { ask: [...rules.execAsk], deny: [...rules.execDeny] },
  };
}

interface ParsedPermissionsPatch {
  tools?: Record<string, ToolRule | null>;
  execAsk?: string[];
  execDeny?: string[];
}

function parsePatternList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error(`${label} must be an array of strings`);
    const trimmed = item.trim();
    if (trimmed !== "") out.push(trimmed);
  }
  return out;
}

function parseToolPatch(tool: string, value: unknown): ToolRule | null {
  if (value === null) return null;
  if (value === "ask" || value === "deny") return value;
  if (!isRecord(value)) {
    throw new Error(`permission rule for "${tool}" must be "ask", "deny", an action rule object or null`);
  }
  for (const [key, rule] of Object.entries(value)) {
    if (key.trim() === "" || UNSAFE_KEYS.has(key)) {
      throw new Error(`invalid action key in permission rule for "${tool}"`);
    }
    if (rule !== "auto" && rule !== "ask" && rule !== "deny") {
      throw new Error(`permission rule for "${tool}.${key}" must be "auto", "ask" or "deny"`);
    }
  }
  return normalizeToolRule(value) ?? null;
}

function parsePermissionsPatch(body: unknown): ParsedPermissionsPatch {
  if (!isRecord(body)) throw new Error("Expected a JSON object");
  const out: ParsedPermissionsPatch = {};
  if (body["tools"] !== undefined) {
    if (!isRecord(body["tools"])) throw new Error("tools must be an object");
    const tools: Record<string, ToolRule | null> = {};
    for (const [name, value] of Object.entries(body["tools"])) {
      const tool = name.trim();
      if (tool === "" || UNSAFE_KEYS.has(tool)) throw new Error("invalid tool name in tools");
      tools[tool] = parseToolPatch(tool, value);
    }
    out.tools = tools;
  }
  if (body["exec"] !== undefined) {
    if (!isRecord(body["exec"])) throw new Error("exec must be an object");
    if (body["exec"]["ask"] !== undefined) {
      out.execAsk = parsePatternList(body["exec"]["ask"], "exec.ask");
    }
    if (body["exec"]["deny"] !== undefined) {
      out.execDeny = parsePatternList(body["exec"]["deny"], "exec.deny");
    }
  }
  return out;
}

/** Applies a permission patch to kou.config.json and the shared Policy. Throws a readable
 *  Error for invalid input; the route maps it to 400. */
export function applyPermissionsPatch(body: unknown, opts: LivePermissionsOptions): PermissionsSnapshot {
  const patch = parsePermissionsPatch(body);
  const config = readConfigObject(opts.configPath);
  const currentPermissions = isRecord(config["permissions"]) ? { ...config["permissions"] } : {};
  const nextPermissions: Record<string, unknown> = { ...currentPermissions };

  if (patch.tools !== undefined) {
    const currentTools = isRecord(nextPermissions["tools"]) ? { ...nextPermissions["tools"] } : {};
    for (const [name, rule] of Object.entries(patch.tools)) {
      if (rule === null) delete currentTools[name];
      else currentTools[name] = rule;
    }
    if (Object.keys(currentTools).length === 0) delete nextPermissions["tools"];
    else nextPermissions["tools"] = currentTools;
  }

  const currentExec = isRecord(nextPermissions["exec"]) ? { ...nextPermissions["exec"] } : {};
  if (patch.execAsk !== undefined) currentExec["ask"] = patch.execAsk;
  if (patch.execDeny !== undefined) currentExec["deny"] = patch.execDeny;
  if (Object.keys(currentExec).length > 0) nextPermissions["exec"] = currentExec;

  if (Object.keys(nextPermissions).length === 0) delete config["permissions"];
  else config["permissions"] = nextPermissions;

  writeConfigObject(opts.configPath, config);

  const parsed = policyOptionsFromConfig({ permissions: config["permissions"] }, opts.policy.dataDir);
  opts.policy.updateRules({
    toolRules: parsed.toolRules ?? {},
    execAsk: parsed.execAsk ?? [],
    execDeny: parsed.execDeny ?? [],
  });
  return permissionsSnapshot(opts);
}

export function modelProfilesSnapshot(profiles: ModelProfiles): ModelProfilesSnapshot {
  return { profiles: listProfiles(profiles) };
}

/** Validates and replaces the full model profile list. Throws a readable Error for invalid
 *  input; the route maps it to 400. */
export async function applyModelProfilesPatch(
  body: unknown,
  opts: LiveModelProfilesOptions,
): Promise<ModelProfilesSnapshot> {
  const parsed = await parseModelProfilesPatch(body, opts.list(), opts.inUse);
  const config = readConfigObject(opts.configPath);
  config["modelProfiles"] = modelProfilesToConfig(parsed.profiles);
  writeConfigObject(opts.configPath, config);
  await opts.replace(parsed.profiles);
  return modelProfilesSnapshot(opts.list());
}

/** Canonical id of a profile given by id or name; "" clears the choice and undefined is unknown. */
export function profileIdFor(ctx: PushChannelContext, input: string): string | undefined {
  const wanted = input.trim();
  const profiles = ctx.opts.modelProfiles?.list();
  return wanted === "" || profiles === undefined ? wanted : findModelProfileId(profiles, wanted);
}

export function decisionModelSnapshot(model: DecisionModel): DecisionModel {
  return { provider: model.provider.trim(), model: model.model.trim() };
}

/** Validates, persists and applies the global decision model. Throws a readable Error for
 *  invalid input; the route maps it to 400. */
export function applyDecisionModelPatch(
  body: unknown,
  opts: LiveDecisionModelOptions,
): DecisionModel {
  const parsed = DecisionModelSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(issue === undefined ? "invalid decision model" : issue.message);
  }
  const next: DecisionModel = { provider: parsed.data.provider, model: parsed.data.model };
  const config = readConfigObject(opts.configPath);
  config["decisionModel"] = next;
  writeConfigObject(opts.configPath, config);
  opts.replace(next);
  return decisionModelSnapshot(opts.read());
}
