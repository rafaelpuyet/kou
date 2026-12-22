import { execFile, spawn } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import { childEnv } from "./context-env.js";
import { truncate } from "./context-text.js";

interface ExecFileResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const TIMEOUT_OUTPUT_CAP = 50_000;
const POWERSHELL_UTF8 = "try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{};";

/** The system shell for one command. Windows PowerShell writes in the OEM code page unless told
 * otherwise; `using` and `param` must stay the first statement, so those run as written. */
export function systemShell(command: string): { shell: string; args: string[] } {
  if (process.platform !== "win32") return { shell: "bash", args: ["-c", command] };
  const script = /^\s*(?:#|using\s|param\s*\(|\[cmdletbinding)/i.test(command) ? command : `${POWERSHELL_UTF8}${command}`;
  return { shell: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script] };
}

/** A command cut by its deadline, distinct from a plain failure. */
export class CommandTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandTimeoutError";
  }
}

/** A deadline cut is not a plain failure: the caller needs the limit and the partial output. */
function timeoutError(
  cmd: string,
  args: string[],
  timeoutMs: number,
  stdout: string,
  stderr: string,
  exitCode: number | undefined,
): CommandTimeoutError {
  const partial = (label: string, text: string): string => {
    const body = text.trim();
    return `${label}:\n${body === "" ? "(empty)" : truncate(text.trimEnd(), TIMEOUT_OUTPUT_CAP)}`;
  };
  return new CommandTimeoutError(
    [
      `Command timed out: it exceeded the ${timeoutMs} ms limit (${cmd} ${args.join(" ").replace(POWERSHELL_UTF8, "")})`,
      `exit code: ${exitCode === undefined ? "none (killed)" : String(exitCode)}`,
      partial("partial stdout", stdout),
      partial("partial stderr", stderr),
    ].join("\n"),
  );
}

/** Kills the command AND everything it started. Without this, a cut leaves the child's
 * own children running: the build keeps the port and the turn has already moved on. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    // taskkill needs the parent alive to walk the tree, so this runs while it still is.
    spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }).on("error", () => undefined);
    return;
  }
  // The child leads its own group (spawned detached), so the negative pid reaches all of it.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** The cut's own error: callers and the tests read the name, not the message. */
function abortedError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  (err as { code?: string }).code = "ABORT_ERR";
  return err;
}

export function runExecFile(
  cmd: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; maxBuffer?: number; signal?: AbortSignal; extraEnv?: Record<string, string> },
): Promise<ExecFileResult> {
  // A non-positive timeout is "no deadline", the contract execFile already had.
  const deadline = options.timeoutMs > 0 ? options.timeoutMs : 0;
  return new Promise((res, rej) => {
    let timedOut = false;
    let aborted = false;
    const child = execFile(
      cmd,
      args,
      {
        cwd: options.cwd,
        // 0 means no deadline (the routine script's case); the backstop fires after our own
        // timer already took the tree down.
        timeout: deadline === 0 ? 0 : deadline + 1_000,
        detached: process.platform !== "win32",
        maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
        env: childEnv(options.extraEnv),
      } as ExecFileOptions,
      (error, stdout, stderr) => {
        if (timer !== undefined) clearTimeout(timer);
        const out = stdout.toString();
        const err = stderr.toString();
        const code = (error as { code?: unknown } | null)?.code;
        options.signal?.removeEventListener("abort", onAbort);
        if (aborted) return rej(abortedError());
        if (timedOut) {
          return rej(timeoutError(cmd, args, options.timeoutMs, out, err, typeof code === "number" ? code : undefined));
        }
        // Only the deadline comes without a string code, so `killed` is unambiguous.
        if (error && (error as { killed?: boolean }).killed === true && typeof code !== "string") {
          return rej(timeoutError(cmd, args, options.timeoutMs, out, err, typeof code === "number" ? code : undefined));
        }
        // Everything else (maxBuffer overflow, missing binary) keeps its raw error, with
        // what the command did print: a capped stream is not a silent failure.
        if (error && typeof code !== "number") {
          const partial = [
            out.trim() === "" ? "" : `partial stdout:\n${truncate(out.trimEnd(), TIMEOUT_OUTPUT_CAP)}`,
            err.trim() === "" ? "" : `partial stderr:\n${truncate(err.trimEnd(), TIMEOUT_OUTPUT_CAP)}`,
          ].filter((part) => part !== "");
          if (partial.length > 0) error.message = `${error.message}\n${partial.join("\n")}`;
          return rej(error);
        }
        res({ stdout: out, stderr: err, exitCode: typeof code === "number" ? code : 0 });
      },
    );
    const timer =
      deadline === 0
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            killTree(child.pid);
          }, deadline);
    // A cut turn kills the tree itself, before the shell dies and takes the way down with it.
    const onAbort = (): void => {
      aborted = true;
      killTree(child.pid);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted === true) onAbort();
  });
}
