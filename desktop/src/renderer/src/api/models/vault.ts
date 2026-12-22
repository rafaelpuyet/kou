import { asObject, num, str } from "./parse";

export interface VaultStatus {
  hasPin: boolean;
  unlocked: boolean;
  locked: boolean;
  legacy: boolean;
  lockoutUntil: number | null;
  retryAfterSeconds: number;
}

export interface VaultCredentialSummary {
  id: string;
  title: string;
  type: string;
}

export interface VaultLoginInput {
  type: "login";
  title: string;
  identifier: string;
  password: string;
  domain: string;
}

export interface VaultCardInput {
  type: "card";
  title: string;
  number: string;
  expiry: string;
  cvv: string;
  domain: string;
}

export type VaultCredentialInput = VaultLoginInput | VaultCardInput;

export function parseVaultStatus(raw: unknown): VaultStatus {
  const json = asObject(raw);
  const lockoutUntil =
    typeof json.lockoutUntil === "number" && Number.isFinite(json.lockoutUntil)
      ? json.lockoutUntil
      : null;
  return {
    hasPin: json.hasPin === true,
    unlocked: json.unlocked === true,
    locked: json.locked === true,
    legacy: json.legacy === true,
    lockoutUntil,
    retryAfterSeconds: num(json.retryAfterSeconds),
  };
}

export function parseVaultCredential(raw: unknown): VaultCredentialSummary {
  const json = asObject(raw);
  return {
    id: str(json.id),
    title: str(json.title),
    type: str(json.type),
  };
}
