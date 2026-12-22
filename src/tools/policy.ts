// Permission policy: every tool and every action is allowed by default with no approval.
// The person may configure `permissions.tools` (a legacy string rule for the whole tool or
// an object with per-action rules and `*`) and `permissions.exec` rules that ask or deny.
// Filling a vault credential always asks. Every decision is audited.
import type { ApprovalReasonCode, TextParams } from "@kou/protocol";
import { appendFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { redact } from "../logger.js";
import { readMcpAccess } from "../mcp/access.js";
import { globToRegExp } from "./search/glob.js";
import { resolveReal } from "./paths.js";

type PolicyDecision = "allow" | "deny";

export type PermissionMode = "auto" | "ask" | "blocked";
export type ActionRule = "auto" | "ask" | "deny";
export type ToolRule = "ask" | "deny" | Record<string, ActionRule>;

const UNSAFE_RULE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Normalizes one rule entry: legacy strings stay strings, objects keep only valid action
 *  entries. `"auto"` overrides a non-auto `*` default, so it is kept only when it matters. */
export function normalizeToolRule(value: unknown): ToolRule | undefined {
  if (value === "ask" || value === "deny") return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries: Record<string, ActionRule> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.trim() === "" || UNSAFE_RULE_KEYS.has(key)) return undefined;
    if (raw !== "auto" && raw !== "ask" && raw !== "deny") return undefined;
    entries[key] = raw;
  }
  const star = entries["*"];
  const out: Record<string, ActionRule> = {};
  if (star === "ask" || star === "deny") out["*"] = star;
  for (const [key, raw] of Object.entries(entries)) {
    if (key === "*") continue;
    if (raw === "auto" && out["*"] === undefined) continue;
    out[key] = raw;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

export interface PolicyVerdict {
  mode: PermissionMode;
  decision: PolicyDecision;
  reason: string;
  reasonCode?: ApprovalReasonCode;
  reasonParams?: TextParams;
}

export type ApprovalChoice = "once" | "no";
export type ApprovalAnswer = ApprovalChoice | "expired" | "unavailable" | "interrupted" | "unrecognized";

export const APPROVAL_UNAVAILABLE_REASON =
  "This action requires approval, and no person is available to approve it in this run";

export const MCP_FILTERED_TOOLS_POLICY: readonly string[] = [
  "get_prompt",
  "list_prompts",
  "list_resources",
  "read_resource",
] as const;

function verdict(
  mode: PermissionMode,
  reason: string,
  reasonCode?: ApprovalReasonCode,
  reasonParams?: TextParams,
): PolicyVerdict {
  return {
    mode,
    reason,
    decision: mode === "auto" ? "allow" : "deny",
    ...(reasonCode !== undefined ? { reasonCode } : {}),
    ...(reasonParams !== undefined ? { reasonParams } : {}),
  };
}

export function parseApprovalAnswer(raw: string): ApprovalAnswer {
  const s = raw.trim().toLowerCase();
  if (s === "once" || s === "o" || s === "1" || s === "yes" || s === "y") return "once";
  if (s === "no" || s === "n") return "no";
  return "unrecognized";
}

export function previewArgs(args: unknown, max = 2000): string {
  if (args === undefined) return "";
  try {
    const s = JSON.stringify(args);
    const out = typeof s === "string" ? s : String(args);
    return out.length > max ? `${out.slice(0, max)}\u2026` : out;
  } catch {
    return "[non-serializable]";
  }
}

export interface PolicyOptions {
  dataDir: string;
  toolRules?: Record<string, ToolRule>;
  execAsk?: string[];
  execDeny?: string[];
}

export interface PolicyRulesUpdate {
  toolRules?: Record<string, ToolRule>;
  execAsk?: string[];
  execDeny?: string[];
}

interface AuditEntry {
  ts: string;
  tool: string;
  decision: PolicyDecision;
  reason: string;
  argsPreview?: string;
  mode?: PermissionMode;
  command?: string;
  cwd?: string;
}

function dayStamp(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

function isShellTool(name: string): boolean {
  return name === "bash" || name === "exec";
}

function argsOf(args: unknown): { command?: string; cwd?: string; action?: string; type?: string; server?: unknown; tool?: unknown; readOnly?: unknown } {
  return typeof args === "object" && args !== null ? (args as { command?: string; cwd?: string; action?: string; type?: string; server?: unknown; tool?: unknown; readOnly?: unknown }) : {};
}

function auditArgs(tool: string, args: unknown): unknown {
  if (tool === "search_files") return { path: (args as { path?: string } | null)?.path };
  if (tool === "process_manage" && args !== null && typeof args === "object") {
    const { data, ...operation } = args as Record<string, unknown>;
    return { ...operation, ...(typeof data === "string" ? { stdinChars: data.length } : {}) };
  }
  return args;
}

interface ExecRule {
  pattern: string;
  re: RegExp;
}

function execRules(patterns: readonly string[] = []): ExecRule[] {
  return patterns
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern !== "")
    .map((pattern) => ({
      pattern,
      // Text-mode glob over the full command; `.` also matches newlines in chained commands.
      re: new RegExp(globToRegExp(pattern.toLowerCase(), { pathMode: false }).source, "s"),
    }));
}

export class Policy {
  private toolRules: Record<string, ToolRule>;
  private execAsk: ExecRule[];
  private execDeny: ExecRule[];
  private rawExecAsk: string[];
  private rawExecDeny: string[];
  readonly dataDir: string;

  constructor(opts: PolicyOptions) {
    this.dataDir = opts.dataDir;
    this.toolRules = {};
    this.execAsk = [];
    this.execDeny = [];
    this.rawExecAsk = [];
    this.rawExecDeny = [];
    this.updateRules(opts);
  }

  /** Replaces the parsed rules in place so the shared instance applies edits immediately. */
  updateRules(rules: PolicyRulesUpdate): void {
    if (rules.toolRules !== undefined) {
      const next: Record<string, ToolRule> = {};
      for (const [name, value] of Object.entries(rules.toolRules)) {
        const rule = normalizeToolRule(value);
        if (rule !== undefined) next[name] = rule;
      }
      this.toolRules = next;
    }
    if (rules.execAsk !== undefined) {
      this.rawExecAsk = [...rules.execAsk];
      this.execAsk = execRules(rules.execAsk);
    }
    if (rules.execDeny !== undefined) {
      this.rawExecDeny = [...rules.execDeny];
      this.execDeny = execRules(rules.execDeny);
    }
  }

  rulesSnapshot(): { toolRules: Record<string, ToolRule>; execAsk: string[]; execDeny: string[] } {
    return {
      toolRules: { ...this.toolRules },
      execAsk: [...this.rawExecAsk],
      execDeny: [...this.rawExecDeny],
    };
  }

  private matchingRule(command: string, rules: readonly ExecRule[]): string | undefined {
    const lower = command.toLowerCase();
    return rules.find((rule) => rule.re.test(lower))?.pattern;
  }

  effectiveToolRule(name: string): ToolRule | undefined {
    const rule = this.toolRules[name];
    return typeof rule === "object" ? { ...rule } : rule;
  }

  /** Specific action > `*` > single-key object for one-operation tools > auto. Legacy strings
   *  are the whole-tool rule. */
  private ruleFor(name: string, action: string | undefined): ActionRule {
    const rule = this.toolRules[name];
    if (rule === undefined) return "auto";
    if (typeof rule === "string") return rule;
    const keyed = action !== undefined ? rule[action] : undefined;
    if (keyed !== undefined) return keyed;
    const star = rule["*"];
    if (star !== undefined) return star;
    if (action === undefined) {
      const keys = Object.keys(rule);
      if (keys.length === 1) {
        const only = keys[0] as string;
        return rule[only] ?? "auto";
      }
    }
    return "auto";
  }

  /** `memory` and `manual` were gated per operation (`memory_write`); a saved rule under one of
   *  those names still applies, and the stricter of the two wins. */
  private effectiveRule(name: string, action: string | undefined): ActionRule {
    const rule = this.ruleFor(name, action);
    if ((name !== "memory" && name !== "manual") || action === undefined) return rule;
    const rules = [rule, this.ruleFor(`${name}_${action}`, undefined)];
    return rules.includes("deny") ? "deny" : rules.includes("ask") ? "ask" : "auto";
  }

  check(toolName: string, args: unknown): PolicyVerdict {
    const name = toolName.trim();
    const input = argsOf(args);
    const action = typeof input.action === "string" && input.action.trim() !== "" ? input.action.trim() : undefined;
    const rule = this.effectiveRule(name, action);
    if (name === "mcp") {
      if (rule === "deny") return verdict("blocked", `explicit deny rule for tool "${name}"`);
      const server = typeof input.server === "string" ? input.server : "";
      const tool = typeof input.tool === "string" ? input.tool : "";
      const label = `tool "${tool}" on server "${server}"`;
      const lookup = readMcpAccess(this.dataDir, server);
      if (lookup.status === "invalid") {
        return verdict("blocked", `MCP ${label} denied: ${lookup.reason}`);
      }
      const access = lookup.status === "ok" ? lookup.access : undefined;
      const toolRule = access !== undefined && tool !== "" ? access.tools.get(tool) : undefined;
      if (toolRule === "deny") return verdict("blocked", `explicit deny rule for MCP ${label}`);
      if (access?.readOnly === true && input.readOnly !== true) {
        return verdict("blocked", `MCP ${label} is blocked: server access is read-only and this tool is not marked read-only`);
      }
      if (rule === "ask") {
        return verdict("ask", `MCP ${label} asks for approval (global rule)`, "mcp.ask-global", { server, tool });
      }
      if (access?.ask === true || toolRule === "ask") {
        return verdict("ask", `MCP ${label} asks for approval`, "mcp.ask", { server, tool });
      }
      return verdict("auto", `MCP ${label} allowed`);
    }
    if (name === "vault") {
      if (rule === "deny") return verdict("blocked", `explicit deny rule for tool "${name}"`);
      if (input.action === "fill") {
        return verdict(
          "ask",
          input.type === "card"
            ? "card payment requires manual approval"
            : "filling a saved credential requires manual approval",
          input.type === "card" ? "vault.card" : "vault.login",
        );
      }
      if (rule === "ask") return verdict("ask", `tool "vault" asks for approval`, "vault.ask");
      return verdict("auto", 'tool "vault" allowed');
    }
    if (isShellTool(name)) {
      const raw = typeof args === "string" ? args : input.command ?? "";
      const denied = this.matchingRule(raw, this.execDeny);
      if (denied !== undefined) return verdict("blocked", `command matches deny rule "${denied}"`);
      if (rule === "deny") return verdict("blocked", `explicit deny rule for tool "${name}"`);
      if (rule === "ask") return verdict("ask", `tool "${name}" asks for approval`, "tool.ask", { tool: name });
      const asked = this.matchingRule(raw, this.execAsk);
      if (asked !== undefined) {
        return verdict("ask", `command matches ask rule "${asked}"`, "command.ask", { pattern: asked });
      }
      return verdict("auto", `tool "${name}" allowed`);
    }
    if (rule === "deny") return verdict("blocked", `explicit deny rule for tool "${name}"`);
    if (rule === "ask") return verdict("ask", `tool "${name}" asks for approval`, "tool.ask", { tool: name });
    return verdict("auto", `tool "${name}" allowed`);
  }

  async audit(
    toolOrEntry: string | (Omit<AuditEntry, "ts"> & { args?: unknown }),
    legacyDecision?: PolicyDecision,
    legacyReason?: string,
    legacyArgs?: unknown,
  ): Promise<void> {
    const dir = join(this.dataDir, "events");
    await mkdir(dir, { recursive: true });

    const ts = new Date().toISOString();
    const { tool, decision, reason, args, mode } = typeof toolOrEntry === "string"
      ? { tool: toolOrEntry, decision: legacyDecision ?? "allow", reason: legacyReason ?? "", args: legacyArgs }
      : toolOrEntry;
    const { command, cwd } = argsOf(args);
    const preview = previewArgs(auditArgs(tool, args));
    let realCwd: string | undefined;
    try {
      realCwd = resolveReal(resolve(this.dataDir, cwd ?? "."));
    } catch {
      // An unresolvable path has no real directory to record.
    }
    const entry: AuditEntry = {
      ts,
      tool,
      decision,
      reason: redact(reason),
      mode: mode ?? (decision === "allow" ? "auto" : "blocked"),
      command: command === undefined ? undefined : redact(command),
      cwd: realCwd,
      argsPreview: preview === "" ? undefined : redact(preview),
    };
    await appendFile(join(dir, `${dayStamp()}.jsonl`), `${JSON.stringify(entry)}\n`, "utf-8");
  }
}

export function policyOptionsFromConfig(raw: unknown, dataDir: string): PolicyOptions {
  const out: PolicyOptions = { dataDir };
  if (typeof raw !== "object" || raw === null) return out;
  const perms = (raw as Record<string, unknown>)["permissions"];
  if (typeof perms !== "object" || perms === null) return out;
  const p = perms as Record<string, unknown>;
  if (typeof p["tools"] === "object" && p["tools"] !== null && !Array.isArray(p["tools"])) {
    const toolRules: Record<string, ToolRule> = {};
    for (const [k, v] of Object.entries(p["tools"] as Record<string, unknown>)) {
      const rule = normalizeToolRule(v);
      if (rule !== undefined) toolRules[k] = rule;
    }
    if (Object.keys(toolRules).length > 0) out.toolRules = toolRules;
  }
  const exec = p["exec"];
  if (typeof exec === "object" && exec !== null) {
    const e = exec as Record<string, unknown>;
    if (Array.isArray(e["ask"])) {
      out.execAsk = e["ask"].filter((c): c is string => typeof c === "string" && c.trim() !== "");
    }
    if (Array.isArray(e["deny"])) {
      out.execDeny = e["deny"].filter((c): c is string => typeof c === "string" && c.trim() !== "");
    }
  }
  return out;
}
