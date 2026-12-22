// Shared test helper: `process.kill(pid, 0)` only answers "this number is taken",
// and Windows hands a freed pid straight to the next process, so a parallel suite's
// child can wear our child's number. Ask the OS what the process runs before
// calling a taken number a leak.
import { execFileSync } from "node:child_process";

const IS_WIN = process.platform === "win32";

export type PidOwner = "ours" | "foreign" | "unknown";

/** Asks the OS what that pid is running. `marker` is a substring only the child's
 * command line carries; a command line that names it is the child, any other is a
 * recycled number. Best effort: `unknown` keeps the failure (a hidden leak is
 * worse than a flake). */
export function pidOwner(pid: number, marker: string): PidOwner {
  try {
    const out = IS_WIN
      ? execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
          ],
          { encoding: "utf-8", windowsHide: true, timeout: 15_000 },
        )
      : execFileSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf-8", timeout: 15_000 });
    return out.includes(marker) ? "ours" : "foreign";
  } catch {
    return "unknown";
  }
}

/** Polls until the child is gone. A taken number only means the cut failed when the
 * process behind it is really the child still running; otherwise the pid was
 * recycled and the cut did its job. Returns false only for a confirmed (or
 * unverifiable) leak. `label` tags the `[label]`-style diagnostic written to
 * stderr when the number stays taken. */
export async function isGone(
  pid: number,
  marker: string,
  deadlineMs: number,
  label: string,
): Promise<boolean> {
  for (let i = 0; i < Math.ceil(deadlineMs / 50); i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const owner = pidOwner(pid, marker);
  process.stderr.write(
    owner === "ours"
      ? `[${label}] pid ${pid} is still the child after ${deadlineMs} ms: the cut did not kill it\n`
      : owner === "foreign"
        ? `[${label}] pid ${pid} now belongs to another process; the cut did kill the child\n`
        : `[${label}] pid ${pid} still exists and could not be identified\n`,
  );
  return owner !== "ours";
}
