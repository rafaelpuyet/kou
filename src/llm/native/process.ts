// Finds and runs an official client installed on this machine, never through a shell.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { processEnv } from "../../env.js";

const WINDOWS = process.platform === "win32";
/** What a launcher written by npm for Windows runs. */
const NPM_SHIM = /"%(?:dp0|~dp0)%?\\?([^"%]+\.(?:c|m)?js)"/i;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Absolute path of a program on PATH. The current folder never counts. */
export function findProgram(name: string, env: NodeJS.ProcessEnv = processEnv()): string | undefined {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const names = WINDOWS ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const folder of path.split(delimiter).map((entry) => entry.replace(/^"|"$/g, ""))) {
    if (!isAbsolute(folder)) continue;
    const found = names.map((file) => join(folder, file)).find(isFile);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A Windows launcher needs a shell, so the script it points to runs with Node directly. */
function commandOf(path: string): { file: string; args: string[] } {
  if (/^\.[cm]?js$/i.test(extname(path))) return { file: process.execPath, args: [path] };
  if (!WINDOWS || extname(path).toLowerCase() !== ".cmd") return { file: path, args: [] };
  const script = NPM_SHIM.exec(readFileSync(path, "utf8"))?.[1];
  if (script === undefined) throw new Error("unknown launcher");
  const beside = join(dirname(path), "node.exe");
  return { file: isFile(beside) ? beside : findProgram("node") ?? process.execPath, args: [join(dirname(path), script)] };
}

export function startProgram(path: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; cwd: string }): ChildProcessWithoutNullStreams {
  const command = commandOf(path);
  return spawn(command.file, [...command.args, ...args], {
    ...options,
    stdio: "pipe",
    windowsHide: true,
    // Its own group, so its children end with it.
    detached: !WINDOWS,
  });
}

/** Ends the program and everything it started. */
export function stopProgram(child: ChildProcessWithoutNullStreams): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (WINDOWS) {
    spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}
