// Sensitive fields live encrypted on disk (Stored*) and are decrypted only at injection time.

/** How a credential is used without asking. For an account it is empty; limits and shops are for cards. */
export interface AutoUse {
  currency?: string;
  /** Null is no limit. */
  perPurchase?: number | null;
  perMonth?: number | null;
  /** Null is any shop. */
  shops?: string[] | null;
  /** `shown`: the largest amount on the page, when it was not the one paid. `left`: the parts of the card that the page had still not asked for. */
  spent?: Array<{ at: number; way: string; amount: number; shown?: number; left?: string[] }>;
}

export interface LoginCredential {
  type: "login";
  id: string;
  title: string;
  identifier: string;
  password: string;
  domain: string;
  auto?: AutoUse;
}

export interface CardCredential {
  type: "card";
  id: string;
  title: string;
  number: string;
  month: number;
  year: number;
  cvv: string;
  /** Older versions tied a card to a site. No longer read; kept as it was stored. */
  domain?: string;
  auto?: AutoUse;
}

export type Credential = LoginCredential | CardCredential;

export type NewCredential = Omit<LoginCredential, "id"> | Omit<CardCredential, "id">;

/** 12-byte IV + ciphertext + 16-byte tag, hex. One IV per field, never reused. */
export interface EncryptedField {
  iv: string;
  data: string;
}

/** Only id/title/type, and the last digits of a card, stay readable, so the agent can list and identify without the key. */
export interface StoredLoginCredential extends Omit<LoginCredential, "password" | "identifier" | "domain" | "auto"> {
  identifier: EncryptedField;
  domain: EncryptedField;
  password: EncryptedField;
  /** A whole copy with its rule, sealed with the key that needs no PIN. Only while it is used without asking. */
  auto?: EncryptedField;
}

/** Card with number, CVV and expiry encrypted. */
export interface StoredCardCredential extends Omit<CardCredential, "number" | "cvv" | "month" | "year" | "domain" | "auto"> {
  /** How the person tells their cards apart. Missing until the vault opens once after an update. */
  last4?: string;
  number: EncryptedField;
  cvv: EncryptedField;
  month: EncryptedField;
  year: EncryptedField;
  domain?: EncryptedField;
  auto?: EncryptedField;
}

export type StoredCredential = StoredLoginCredential | StoredCardCredential;
