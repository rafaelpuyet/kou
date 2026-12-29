import { asObject, list, num, str } from "./parse";

export interface VaultUse {
  site: string;
  receiver: string;
  logo?: string;
  purpose: string;
  purchase: {
    amount: number;
    currency: string;
    shop: string;
    site: string;
    recurring: string;
    items: { name: string; detail: string; amount: number | null; image?: string }[];
  } | null;
  /** The one proposed goes first. */
  accounts: { id: string; title: string; last4: string }[];
}

const picture = (value: unknown): string | undefined => {
  const source = str(value);
  return /^data:image\//.test(source) ? source : undefined;
};

export function parseVaultUse(raw: unknown): VaultUse | null {
  const json = asObject(raw);
  const accounts = list(json.accounts).map(asObject).map((item) => ({ id: str(item.id), title: str(item.title), last4: str(item.last4) }));
  if (!str(json.site) || accounts.length === 0) return null;
  const purchase = asObject(json.purchase);
  // A payment that does not say how much is shown as the older one-sentence request.
  if (json.type === "card" && typeof purchase.amount !== "number") return null;
  return {
    site: str(json.site),
    receiver: str(json.receiver),
    logo: picture(json.logo),
    purpose: str(json.purpose),
    accounts,
    purchase: json.type !== "card" ? null : {
      amount: num(purchase.amount),
      currency: str(purchase.currency),
      shop: str(purchase.shop),
      site: str(purchase.site),
      recurring: str(purchase.recurring),
      items: list(purchase.items).map(asObject).map((item) => ({
        name: str(item.name),
        detail: str(item.detail),
        amount: typeof item.amount === "number" ? item.amount : null,
        image: picture(item.image),
      })),
    },
  };
}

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
