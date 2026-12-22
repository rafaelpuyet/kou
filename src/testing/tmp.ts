// Shared test helpers: temporary directory + automatic cleanup.
// Avoids repeating mkdtemp/rm in every test suite.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Creates a temporary directory with a prefix. */
function tmpDir(prefix = "kou-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** Deletes a temporary directory (best-effort). */
function cleanup(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** Creates a tmp directory, runs `fn`, and always removes it. Replaces per-test try/finally. */
export async function withDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await tmpDir(prefix);
  try {
    return await fn(dir);
  } finally {
    await cleanup(dir);
  }
}

/** Runs `fn` with a temporary provider catalog as the working directory's `providers.json`.
 * The repo ships no provider of its own, and code that resolves one reads the cwd. */
export async function withCatalog<T>(entries: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const dir = await tmpDir("kou-catalog-");
  const before = process.cwd();
  await writeFile(join(dir, "providers.json"), JSON.stringify(entries));
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
    await cleanup(dir);
  }
}
