// Background process management: spawn (via bash background=true) and manage through a
// single `process_manage` tool. In-memory registry, killed on shutdown, no network.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { StringDecoder } from "node:string_decoder";
import { stripAnsi } from "../text.js";
import { childEnv } from "./context-env.js";

/** Rolling output buffer cap (chars). */
const MAX_PROCESS_OUTPUT_CHARS = 200_000;
/** Chars returned by `wait`. */
const WAIT_OUTPUT_CHARS = 2_000;
const KILL_GRACE_MS = 2_000;

function signalCode(signal: NodeJS.Signals | null): number {
  switch (signal) {
    case "SIGTERM":
      return -15;
    case "SIGKILL":
      return -9;
    case "SIGINT":
      return -2;
    default:
      return -1;
  }
}

interface ProcessInfo {
  session_id: string;
  pid: number | null;
  command: string;
  running: boolean;
  exit_code: number | null;
  started_at: string;
  ended_at?: string;
  output_chars: number;
  completion_reason?: string;
  kill_incomplete?: boolean;
}

interface SpawnOptions {
  cwd: string;
}

interface ProcessEntry {
  id: string;
  command: string;
  cwd: string;
  child: ChildProcess;
  decoder: StringDecoder;
  buffer: string;
  running: boolean;
  exitCode: number | null;
  completionReason?: string;
  /** On Windows the exit is a plain code with no signal, so a kill would be
   * indistinguishable from the process ending on its own. */
  terminated: boolean;
  startedAt: string;
  endedAt?: string;
  pollCursor: number;
  waiters: Array<() => void>;
}

function infoOf(e: ProcessEntry): ProcessInfo {
  return {
    session_id: e.id,
    pid: e.child.pid ?? null,
    command: e.command,
    running: e.running,
    exit_code: e.exitCode,
    started_at: e.startedAt,
    ...(e.endedAt !== undefined ? { ended_at: e.endedAt } : {}),
    output_chars: e.buffer.length,
    ...(e.completionReason !== undefined ? { completion_reason: e.completionReason } : {}),
  };
}

export class ProcessRegistry {
  private readonly procs = new Map<string, ProcessEntry>();
  /** Finished entries retain up to 200KB each, so a long-lived daemon would leak. */
  private static readonly KEEP_FINISHED = 50;
  private readonly maxChars = MAX_PROCESS_OUTPUT_CHARS;

  private pruneFinished(): void {
    const finished = [...this.procs.values()].filter((p) => !p.running);
    const excess = finished.length - ProcessRegistry.KEEP_FINISHED;
    if (excess <= 0) return;
    for (const p of finished.slice(0, excess)) this.procs.delete(p.id);
  }

  spawn(command: string, opts: SpawnOptions): ProcessInfo {
    this.pruneFinished();
    const id = `proc_${randomBytes(6).toString("hex")}`;
    const isWin = process.platform === "win32";
    const shell = isWin ? "powershell.exe" : "bash";
    const args = isWin ? ["-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command];
    const child = spawn(shell, args, { cwd: opts.cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: childEnv() });
    const entry: ProcessEntry = {
      id,
      command,
      cwd: opts.cwd,
      child,
      decoder: new StringDecoder("utf8"),
      buffer: "",
      running: true,
      exitCode: null,
      terminated: false,
      startedAt: new Date().toISOString(),
      pollCursor: 0,
      waiters: [],
    };
    this.procs.set(id, entry);
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (d: Buffer) => this.append(entry, d));
    child.stderr?.on("data", (d: Buffer) => this.append(entry, d));
    child.on("error", (err: Error) => {
      this.append(entry, Buffer.from(`\n[spawn error] ${err.message}\n`));
      this.finish(entry, -1, "spawn_error");
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) =>
      this.finish(entry, code ?? signalCode(signal), entry.terminated || signal !== null ? "killed" : "exited"),
    );
    return infoOf(entry);
  }

  list(): ProcessInfo[] {
    return [...this.procs.values()].map(infoOf);
  }

  private resolve(idRaw: string): ProcessEntry {
    const id = idRaw.trim();
    const full = this.procs.get(id);
    if (full !== undefined) return full;
    const matches = [...this.procs.values()].filter((e) => e.id === id || e.id.startsWith(id) || e.id.startsWith(`proc_${id}`));
    if (matches.length === 0) throw new Error(`process not found: ${id}`);
    if (matches.length > 1) throw new Error(`ambiguous process id: ${id} (${matches.length} matches)`);
    return matches[0] as ProcessEntry;
  }

  target(id: string): { session_id: string; command: string; cwd: string } {
    const entry = this.resolve(id);
    return { session_id: entry.id, command: entry.command, cwd: entry.cwd };
  }

  poll(id: string): { info: ProcessInfo; output: string } {
    const e = this.resolve(id);
    const cursor = Math.min(Math.max(0, e.pollCursor), e.buffer.length);
    const output = stripAnsi(e.buffer.slice(cursor));
    e.pollCursor = e.buffer.length;
    return { info: infoOf(e), output };
  }

  log(id: string, offset?: number, limit?: number): { lines: string[]; total: number; info: ProcessInfo } {
    const e = this.resolve(id);
    const all = e.buffer.split(/\r?\n/);
    const lim = Math.max(1, Math.min(limit ?? 200, 5000));
    const off = offset === undefined ? Math.max(0, all.length - lim) : Math.max(0, offset);
    return { lines: all.slice(off, off + lim).map(stripAnsi), total: all.length, info: infoOf(e) };
  }

  async wait(id: string, timeoutSec: number): Promise<{ info: ProcessInfo; output: string; timed_out: boolean }> {
    const e = this.resolve(id);
    if (e.running) {
      await new Promise<void>((res) => {
        const t = setTimeout(() => {
          e.waiters = e.waiters.filter((w) => w !== done);
          res();
        }, Math.max(0, timeoutSec) * 1000);
        const done = (): void => {
          clearTimeout(t);
          res();
        };
        e.waiters.push(done);
      });
    }
    const tail = e.buffer.slice(Math.max(0, e.buffer.length - WAIT_OUTPUT_CHARS));
    return { info: infoOf(e), output: stripAnsi(tail), timed_out: e.running };
  }

  private stdinFor(id: string): { entry: ProcessEntry; stdin: NonNullable<ChildProcess["stdin"]> } {
    const entry = this.resolve(id);
    if (!entry.running) {
      const code = entry.exitCode === null ? "" : ` (exit code ${entry.exitCode})`;
      throw new Error(`process ${entry.id} is not running${code}`);
    }
    const stdin = entry.child.stdin;
    if (stdin === null || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      throw new Error(`process ${entry.id} stdin is not available`);
    }
    return { entry, stdin };
  }

  write(id: string, data: string): ProcessInfo {
    const { entry, stdin } = this.stdinFor(id);
    stdin.write(data);
    return infoOf(entry);
  }

  submit(id: string, data: string): ProcessInfo {
    const { entry, stdin } = this.stdinFor(id);
    stdin.write(`${data}\n`);
    return infoOf(entry);
  }

  close(id: string): ProcessInfo {
    const { entry, stdin } = this.stdinFor(id);
    stdin.end();
    return infoOf(entry);
  }

  private async snapshotDescendants(rootPid: number): Promise<number[]> {
    try {
      const out = await new Promise<string>((res) => {
        const ps = spawn("ps", ["-A", "-o", "pid=,ppid="], { windowsHide: true, env: childEnv() });
        let data = "";
        ps.stdout?.on("data", (d: Buffer) => {
          data += d.toString("utf8");
        });
        ps.on("error", () => res(""));
        ps.on("exit", () => res(data));
      });
      const parentOf = new Map<number, number>();
      for (const line of out.split("\n")) {
        const m = line.trim().split(/\s+/);
        if (m.length < 2) continue;
        const pid = Number(m[0]);
        const ppid = Number(m[1]);
        if (Number.isFinite(pid) && Number.isFinite(ppid)) parentOf.set(pid, ppid);
      }
      const result: number[] = [];
      const stack = [rootPid];
      while (stack.length > 0) {
        const cur = stack.pop() as number;
        for (const [pid, ppid] of parentOf) {
          if (ppid === cur && pid !== rootPid && !result.includes(pid)) {
            result.push(pid);
            stack.push(pid);
          }
        }
      }
      return result;
    } catch {
      return [];
    }
  }

  private alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private async posixTreeKill(rootPid: number): Promise<void> {
    const descendants = await this.snapshotDescendants(rootPid);
    try {
      process.kill(rootPid, "SIGTERM");
    } catch {
      // already gone
    }
    await sleep(KILL_GRACE_MS);
    for (const pid of [...descendants].reverse()) {
      if (this.alive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    if (this.alive(rootPid)) {
      try {
        process.kill(rootPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }

  private async terminate(e: ProcessEntry): Promise<void> {
    e.terminated = true;
    const pid = e.child.pid;
    if (process.platform === "win32" && pid !== undefined) {
      await new Promise<void>((res) => {
        const k = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, env: childEnv() });
        k.on("exit", () => res());
        k.on("error", () => res());
      });
    } else if (pid !== undefined) {
      await this.posixTreeKill(pid);
    } else {
      try {
        e.child.kill();
      } catch {
        // ignore
      }
    }
  }

  private waitExit(e: ProcessEntry, timeoutMs: number): Promise<void> {
    if (!e.running) return Promise.resolve();
    return new Promise<void>((res) => {
      const t = setTimeout(() => {
        e.waiters = e.waiters.filter((w) => w !== done);
        res();
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(t);
        res();
      };
      e.waiters.push(done);
    });
  }

  async kill(id: string): Promise<ProcessInfo> {
    const e = this.resolve(id);
    if (!e.running) return infoOf(e);
    await this.terminate(e);
    await this.waitExit(e, 3_000);
    if (e.running) return { ...infoOf(e), kill_incomplete: true };
    return infoOf(e);
  }

  async killAll(): Promise<void> {
    await Promise.all([...this.procs.values()].filter((e) => e.running).map((e) => this.terminate(e)));
  }

  async shutdown(timeoutMs = 3000): Promise<void> {
    await this.killAll();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && [...this.procs.values()].some((e) => e.running)) {
      await sleep(50);
    }
  }

  private append(e: ProcessEntry, chunk: Buffer): void {
    // Incremental decoder keeps multibyte UTF-8 sequences split across chunks intact.
    e.buffer += e.decoder.write(chunk);
    if (e.buffer.length > this.maxChars) {
      const removed = e.buffer.length - this.maxChars;
      e.buffer = e.buffer.slice(removed);
      // Keep the poll cursor aligned with the trimmed buffer.
      e.pollCursor = Math.max(0, e.pollCursor - removed);
    }
  }

  private finish(e: ProcessEntry, code: number, reason?: string): void {
    if (!e.running) return;
    e.buffer += e.decoder.end();
    e.running = false;
    e.exitCode = code;
    if (reason !== undefined) e.completionReason = reason;
    e.endedAt = new Date().toISOString();
    const waiters = e.waiters;
    e.waiters = [];
    for (const w of waiters) w();
  }
}
