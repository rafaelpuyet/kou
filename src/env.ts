/** Centralized environment variable access. Read once at startup. */
// Loaded here (before the snapshot below) so a `.env` file is honored no matter
// which module imports the env constants first. Skipped under the test runner
// (which marks its child processes with NODE_TEST_CONTEXT): a developer's real
// `.env` would otherwise leak into assertions that delete a key to unset it.
import { config as loadDotenv } from "dotenv";

if (process.env["NODE_TEST_CONTEXT"] === undefined) loadDotenv();

export const env = {
  model: (process.env["MODEL"] ?? "").trim(),
  logLevel: (process.env["LOG_LEVEL"] ?? "").trim().toLowerCase(),
  maxIterations: process.env["KOU_MAX_ITERATIONS"]?.trim(),
  toolTimeoutMs: process.env["KOU_TOOL_TIMEOUT_MS"]?.trim(),
  chunkTimeoutMs: process.env["KOU_CHUNK_TIMEOUT_MS"]?.trim(),
  firstChunkTimeoutMs: process.env["KOU_FIRST_CHUNK_TIMEOUT_MS"]?.trim(),
  approvalTimeoutMs: process.env["KOU_APPROVAL_TIMEOUT_MS"]?.trim(),
  questionTimeoutMs: process.env["KOU_QUESTION_TIMEOUT_MS"]?.trim(),
  sttProvider: process.env["KOU_STT_PROVIDER"]?.trim(),
  onnxDevice: (process.env["KOU_ONNX_DEVICE"] ?? "").trim().toLowerCase(),
} as const;

/**
 * The raw process environment, for the injectable-env seams that must stay
 * dynamic (tests mutate `process.env` for isolation). Routing it through this
 * module keeps every static `process.env` read here. Dynamically-named lookups
 * (KOU_EXEC_ENV is a list) and the deliberate `TZ` write in app.ts stay at their
 * call site.
 */
export function processEnv(): NodeJS.ProcessEnv {
  return process.env;
}
