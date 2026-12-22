// Shared test helper: a valid KOU_VAULT_KEY for the duration of a test.
import { processEnv } from "../env.js";

export const TEST_VAULT_KEY = "0f".repeat(32);

export function withVaultKey<T>(fn: () => Promise<T>): Promise<T> {
  const env = processEnv();
  const prev = env["KOU_VAULT_KEY"];
  env["KOU_VAULT_KEY"] = TEST_VAULT_KEY;
  return fn().finally(() => {
    if (prev === undefined) delete env["KOU_VAULT_KEY"];
    else env["KOU_VAULT_KEY"] = prev;
  });
}
