import { join, resolve } from "node:path";

export function vaultFile(dataDir: string): string {
  return join(resolve(dataDir), "vault", "credentials.json");
}

export function pinFile(dataDir: string): string {
  return join(resolve(dataDir), "vault", "pin.json");
}

export function pepperFile(dataDir: string): string {
  return join(resolve(dataDir), "vault", "pepper.txt");
}

export function lockoutFile(dataDir: string): string {
  return join(resolve(dataDir), "vault", "lockout.json");
}

export function backupFile(dataDir: string): string {
  return `${vaultFile(dataDir)}.bak`;
}
