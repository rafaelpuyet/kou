// Search through ripgrep: linear-time regex, the product's own pruned dirs as the only
// filter (`.gitignore` is not read, same as the walk), and a hard kill at the deadline.
import { spawn } from "node:child_process";
import { relative } from "node:path";
import { truncate } from "../context/context.js";
import { matcher, MAX_BYTES_PER_FILE, MAX_LINE_TEXT, PRUNED_DIRS } from "./search-files.js";
import type { FileMatch, SearchOptions, SearchResult } from "./search-files.js";

/** stdout is bounded: a broad query over a huge tree must not buffer without limit. */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

let rgPathCache: string | null | undefined;

export interface RipgrepTestDouble {
  path: string;
  spawn: typeof spawn;
}

let testDouble: RipgrepTestDouble | undefined;

export function setRipgrepForTests(value: RipgrepTestDouble | null): void {
  testDouble = value ?? undefined;
}

/** The bundled binary, or null when this platform ships none. Resolved once per process. */
export async function ripgrepPath(): Promise<string | null> {
  if (testDouble !== undefined) return testDouble.path;
  if (rgPathCache !== undefined) return rgPathCache;
  try {
    const mod = (await import("@vscode/ripgrep")) as { rgPath?: string };
    rgPathCache = typeof mod.rgPath === "string" && mod.rgPath !== "" ? mod.rgPath : null;
  } catch {
    rgPathCache = null;
  }
  return rgPathCache;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  killed: boolean;
}

function run(rg: string, args: string[], cwd: string, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const spawnProcess = testDouble?.spawn ?? spawn;
    const child = spawnProcess(rg, args, { cwd, windowsHide: true });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let killed = false;
    const finish = (code: number | null): void => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr, killed });
    };
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, Math.max(1, timeoutMs));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_STDOUT_BYTES) {
        killed = true;
        child.kill("SIGKILL");
        return;
      }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: Buffer.concat(out).toString("utf8"), stderr, killed });
    });
    child.on("close", (code) => finish(code));
  });
}

/** Dir names the product never walks; `--max-filesize` mirrors the walk's size cap. */
function commonArgs(opts: SearchOptions): string[] {
  return [
    "--no-config",
    "--no-ignore",
    "--no-ignore-dot",
    "--no-ignore-parent",
    "--no-ignore-vcs",
    "--hidden",
    "--color",
    "never",
    "--max-filesize",
    String(MAX_BYTES_PER_FILE),
    ...PRUNED_DIRS.flatMap((dir) => ["--glob", `!${dir}/**`]),
    ...(opts.glob !== undefined && opts.glob !== "" ? ["--glob", opts.glob] : []),
    ...(opts.ignoreCase === true ? ["--ignore-case"] : []),
  ];
}

/** One `path\0line:text` record per matching line; the NUL keeps Windows paths whole. */
function parseContent(stdout: string, rootDir: string, limit: number): SearchResult {
  const matches: FileMatch[] = [];
  let truncated = false;
  for (const record of stdout.split("\n")) {
    if (record === "") continue;
    const nul = record.indexOf("\0");
    if (nul === -1) continue;
    if (matches.length >= limit) {
      truncated = true;
      break;
    }
    const path = relative(rootDir, record.slice(0, nul));
    const rest = record.slice(nul + 1);
    const colon = rest.indexOf(":");
    const line = Number(colon === -1 ? "" : rest.slice(0, colon));
    const text = colon === -1 ? rest : rest.slice(colon + 1);
    matches.push({ path, ...(Number.isFinite(line) ? { line } : {}), text: truncate(text.replace(/[ \t\r]+$/, ""), MAX_LINE_TEXT) });
  }
  return { total: matches.length, truncated, skippedLarge: 0, matches };
}

function rgFailed(result: RunResult): boolean {
  if (result.killed) return false;
  return result.code !== 0 && result.code !== 1;
}

/**
 * The search with ripgrep, or `null` to let the walk do it: no binary for this platform,
 * a pattern rg refuses to compile (JavaScript lookarounds), or rg failing at all — the
 * walk keeps the promise that any valid `RegExp` works.
 */
export async function rgSearch(
  opts: SearchOptions,
  timeoutMs: number,
): Promise<{ result: SearchResult; killed: boolean } | null> {
  const rg = await ripgrepPath();
  if (rg === null) return null;
  const rootDir = opts.root ?? ".";
  const limit = opts.limit ?? 50;
  const args = commonArgs(opts);
  const runProcess = (extra: string[]): Promise<RunResult> => run(rg, [...args, ...extra], rootDir, timeoutMs);
  if (opts.onlyNames === true) {
    const result = await runProcess(["--files", "--null", "--", rootDir]);
    if (rgFailed(result)) return null;
    const raw = result.stdout.split("\0");
    if (result.killed && raw.length > 0 && raw[raw.length - 1] !== "") raw.pop();
    const rels = raw.filter((p) => p !== "").map((p) => relative(rootDir, p));
    const matchFn = matcher(opts.query, opts.regex === true, opts.ignoreCase === true);
    const matched = rels.filter((rel) => matchFn(rel));
    const matches = matched.slice(0, limit).map((path) => ({ path }));
    return {
      result: { total: matches.length, truncated: matched.length > matches.length, skippedLarge: 0, matches },
      killed: result.killed,
    };
  }
  const queryArgs = opts.regex === true ? [] : ["--fixed-strings"];
  const result = await runProcess([...queryArgs, "--line-number", "--no-heading", "--null", "--", opts.query, rootDir]);
  if (rgFailed(result)) return null;
  return { result: parseContent(result.stdout, rootDir, limit), killed: result.killed };
}
