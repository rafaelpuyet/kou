// Finds and runs an official client installed on this machine, never through a shell.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { processEnv } from "../../env.js";
import type { NativeClientId } from "./client.js";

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

const CUT_MS = 5_000;

/** A client that does not let go of what was cut is opened again instead. */
export async function cutInTime(ending: Promise<unknown>): Promise<void> {
  let late: NodeJS.Timeout | undefined;
  await Promise.race([ending, new Promise((_, reject) => { late = setTimeout(() => reject(new Error("still answering")), CUT_MS); })])
    .finally(() => clearTimeout(late));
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const folders = new Map<NativeClientId, string>();

/** One private folder per client and process, so the path a model reads stays the same between turns. */
export function privateFolder(client: NativeClientId): string {
  const known = folders.get(client);
  if (known !== undefined) return known;
  const prefix = `kou-${client}-`;
  for (const name of readdirSync(tmpdir())) {
    const pid = name.startsWith(prefix) ? Number(/^(\d+)-/.exec(name.slice(prefix.length))?.[1]) : Number.NaN;
    if (Number.isNaN(pid) || alive(pid)) continue;
    try { rmSync(join(tmpdir(), name), { recursive: true, force: true }); } catch { /* a later start tries again */ }
  }
  const created = mkdtempSync(join(tmpdir(), `${prefix}${process.pid}-`));
  process.once("exit", () => { try { rmSync(created, { recursive: true, force: true }); } catch { /* the next start removes it */ } });
  folders.set(client, created);
  return created;
}
