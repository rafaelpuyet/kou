import { runExecFile, truncate } from "../tools/context/context.js";
import { systemShell } from "../tools/context/context-exec.js";
import { policyGate } from "../tools/gate.js";
import type { Policy } from "../tools/policy.js";

export interface RoutineScriptResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function scriptFailureText({ exitCode, stderr, stdout }: { exitCode: number; stderr: string; stdout: string }): string {
  const detail = (stderr || stdout).trim();
  return `Script failed (exit ${exitCode})${detail !== "" ? `:\n${truncate(detail, 2000)}` : ""}`;
}

export type RoutineScriptRunner = (
  script: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<RoutineScriptResult>;

export function defaultScriptRunner(): RoutineScriptRunner {
  return async (script, opts) => {
    const { shell, args } = systemShell(script);
    const r = await runExecFile(shell, args, opts);
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  };
}

/** Same policy as the `bash` tool; headless, so a missing policy is denied too (fail closed). */
export function authorizedScriptRunner(
  policy: Policy | undefined,
  runner: RoutineScriptRunner,
): RoutineScriptRunner {
  return async (script, opts) => {
    if (policy === undefined) throw new Error("routine script has no permission policy");
    return policyGate(policy, "bash", { command: script, cwd: opts.cwd }, () => runner(script, opts));
  };
}

/** Wake gate: false only if the last non-empty stdout line is JSON {"wakeAgent": false}. */
export function parseWakeGate(scriptOutput: string): { wake: boolean; prompt?: string; skills?: string[] } {
  const lines = (scriptOutput ?? "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length === 0) return { wake: true };
  try {
    const gate = JSON.parse((lines[lines.length - 1] as string).trim()) as unknown;
    if (typeof gate === "object" && gate !== null && !Array.isArray(gate)) {
      const obj = gate as Record<string, unknown>;
      if (obj["wakeAgent"] === false) return { wake: false };
      if (obj["wakeAgent"] === true) {
        return {
          wake: true,
          ...(typeof obj["prompt"] === "string" ? { prompt: obj["prompt"] as string } : {}),
          ...(Array.isArray(obj["skills"]) ? { skills: obj["skills"] as string[] } : {}),
        };
      }
    }
    return { wake: true };
  } catch {
    return { wake: true };
  }
}

