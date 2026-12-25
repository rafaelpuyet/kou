// Fixed codemode limits and the core tools the sandbox may call inside `run`.
// The timeout is deliberately not configurable: long jobs belong to bash and process_manage.
export const CODEMODE_TOOL_NAME = "codemode";

export const CODEMODE_CORE_TOOL_NAMES: readonly string[] = [
  "read",
  "write",
  "edit",
  "bash",
  "browser",
  "search_files",
  "search_history",
  "memory",
  "manual",
  "todo",
  "sessions",
  "record",
  "transcribe",
  "process_manage",
  "skill",
  "classify",
] as const;

export const CODEMODE_TIMEOUT_MS = 60_000;
export const CODEMODE_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
export const CODEMODE_STACK_LIMIT_BYTES = 1024 * 1024;
/** Largest JSON envelope one host tool call may return into the sandbox. */
export const CODEMODE_MAX_RESULT_BYTES = 1024 * 1024;
/** Model-facing final result budget; larger output spills to a scratch file. */
export const CODEMODE_MAX_OUTPUT_CHARS = 128 * 1024;
export const CODEMODE_MAX_LOGS_CHARS = 32 * 1024;
export const CODEMODE_MAX_CONCURRENCY = 8;
