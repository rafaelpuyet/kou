// One search entry point: ripgrep when it can do the job, the in-process walk when it
// cannot (a pattern rg refuses, a platform without the binary). Either way the search is
// an operation with a deadline — a pattern that never finishes cannot keep the turn.
import { Worker } from "node:worker_threads";
import { rgSearch } from "./search-rg.js";
import type { SearchOptions, SearchResult } from "./search-files.js";
import { tsWorkerExecArgv } from "../../worker-exec.js";

const DEFAULT_SEARCH_TIMEOUT_MS = 60_000;
/** Dev runs the .ts source; a tsc build leaves .js next to the compiled entry. */
const WALK_WORKER = import.meta.url.endsWith(".ts") ? "./search-worker.ts" : "./search-worker.js";

/** 60 s by default, `KOU_SEARCH_TIMEOUT_MS` to override (tests and tuning). */
export function searchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env["KOU_SEARCH_TIMEOUT_MS"] ?? "");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_SEARCH_TIMEOUT_MS;
}

export interface SearchOutcome extends SearchResult {
  /** True when the deadline cut the search: the matches are what it reached. */
  timedOut: boolean;
}

class SearchDeadline extends Error {}

let walkWorker: Worker | undefined;
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (r: SearchResult) => void; reject: (e: Error) => void }
>();

function dropWorker(): void {
  const worker = walkWorker;
  walkWorker = undefined;
  if (worker !== undefined) void worker.terminate();
}

function ensureWorker(): Worker {
  if (walkWorker !== undefined) return walkWorker;
  const workerPath = new URL(WALK_WORKER, import.meta.url);
  const execArgv = tsWorkerExecArgv(workerPath);
  const worker = new Worker(workerPath, execArgv === undefined ? undefined : { execArgv });
  worker.on("message", (msg: { id: number; result?: SearchResult; error?: string }) => {
    const entry = pending.get(msg.id);
    if (entry === undefined) return;
    pending.delete(msg.id);
    if (msg.error !== undefined) entry.reject(new Error(msg.error));
    else if (msg.result !== undefined) entry.resolve(msg.result);
  });
  worker.on("error", () => {
    for (const entry of pending.values()) entry.reject(new Error("search worker failed"));
    pending.clear();
    dropWorker();
  });
  // The thread must not keep the process alive when no search is in flight.
  worker.unref();
  walkWorker = worker;
  return worker;
}

/** The walk runs in its own thread so a runaway regex costs the thread, never the agent. */
function walkInWorker(opts: SearchOptions, timeoutMs: number): Promise<SearchResult> {
  return new Promise((resolve, reject) => {
    const worker = ensureWorker();
    const id = nextId;
    nextId += 1;
    const timer = setTimeout(() => {
      pending.delete(id);
      dropWorker();
      reject(new SearchDeadline());
    }, timeoutMs);
    pending.set(id, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    worker.postMessage({ id, opts });
  });
}

export async function runSearch(opts: SearchOptions, timeoutMs = searchTimeoutMs()): Promise<SearchOutcome> {
  const started = Date.now();
  const viaRg = await rgSearch(opts, timeoutMs);
  if (viaRg !== null) return { ...viaRg.result, timedOut: viaRg.killed };
  const remaining = Math.max(1, timeoutMs - (Date.now() - started));
  try {
    return { ...(await walkInWorker(opts, remaining)), timedOut: false };
  } catch (err) {
    if (err instanceof SearchDeadline) {
      return { total: 0, truncated: false, skippedLarge: 0, matches: [], timedOut: true };
    }
    throw err;
  }
}
