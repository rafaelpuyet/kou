import { parentPort } from "node:worker_threads";
import { searchFiles } from "./search-files.js";
import type { SearchOptions } from "./search-files.js";

interface Request {
  id: number;
  opts: SearchOptions;
}

parentPort?.on("message", async (msg: Request) => {
  try {
    parentPort?.postMessage({ id: msg.id, result: await searchFiles(msg.opts) });
  } catch (err) {
    parentPort?.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) });
  }
});
