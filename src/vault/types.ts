// Sensitive fields live encrypted on disk (Stored*) and are decrypted only at injection time.

export interface LoginCredential {
  type: "login";
  id: string;
  title: string;
  identifier: string;
  password: string;
  domain: string;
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
}

export type Credential = LoginCredential | CardCredential;

export type NewCredential = Omit<LoginCredential, "id"> | Omit<CardCredential, "id">;

/** 12-byte IV + ciphertext + 16-byte tag, hex. One IV per field, never reused. */
export interface EncryptedField {
  iv: string;
  data: string;
}

/** Only id/title/type stay readable, so the agent can list and identify without the key. */
export interface StoredLoginCredential extends Omit<LoginCredential, "password" | "identifier" | "domain"> {
  identifier: EncryptedField;
  domain: EncryptedField;
  password: EncryptedField;
}

/** Card with number, CVV and expiry encrypted. */
export interface StoredCardCredential extends Omit<CardCredential, "number" | "cvv" | "month" | "year" | "domain"> {
  number: EncryptedField;
  cvv: EncryptedField;
  month: EncryptedField;
  year: EncryptedField;
  domain?: EncryptedField;
}

export type StoredCredential = StoredLoginCredential | StoredCardCredential;
