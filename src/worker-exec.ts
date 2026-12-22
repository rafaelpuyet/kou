// Node 22.16 (the supported floor) does not hand the tsx loader to worker threads, so a .ts
// worker entry fails with ERR_UNKNOWN_FILE_EXTENSION there. Registering tsx inside the worker
// works on every supported version; a tsc build ships .js next to the entry and needs nothing.

/** `execArgv` for a worker whose entry is TypeScript, or undefined for a compiled entry. */
export function tsWorkerExecArgv(workerPath: string | URL): string[] | undefined {
  if (!String(workerPath).endsWith(".ts")) return undefined;
  try {
    const api = import.meta.resolve("tsx/esm/api");
    return ["--import", `data:text/javascript,import{register}from${JSON.stringify(api)};register()`];
  } catch {
    return undefined;
  }
}
