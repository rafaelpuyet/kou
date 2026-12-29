// Shared field validation and normalization for credentials coming from HTTP or forms.
import { cardExpired, parseCardExpiry, validCardNumber } from "@kou/protocol";
import { extractBaseDomain, VaultError } from "./store.js";
import type { Credential, NewCredential } from "./types.js";

export function invalidDomain(value: string): boolean {
  return extractBaseDomain(value) === "";
}

function invalid(message: string): VaultError {
  return new VaultError(400, "invalid_field", message);
}

function stringField(value: unknown, label: string): string {
  if (typeof value !== "string") throw invalid(`${label} is required`);
  return value;
}

function titleField(value: unknown): string {
  const title = stringField(value, "title").trim();
  if (title === "") throw invalid("title cannot be empty");
  return title;
}

function domainField(value: unknown): string {
  const raw = stringField(value, "domain").trim();
  if (raw === "") throw invalid("value cannot be empty");
  if (invalidDomain(raw)) throw invalid("invalid domain: use a host like example.com");
  return extractBaseDomain(raw);
}

export function normalizeLoginInput(body: Record<string, unknown>): Extract<NewCredential, { type: "login" }> {
  const title = titleField(body["title"]);
  const identifier = stringField(body["identifier"], "identifier").trim();
  if (identifier === "") throw invalid("identifier cannot be empty");
  const password = stringField(body["password"], "password");
  if (password === "") throw invalid("password cannot be empty");
  const domain = domainField(body["domain"]);
  return { type: "login", title, identifier, password, domain };
}

/** What was already `saved` is not questioned again: an earlier version accepted it. */
export function normalizeCardInput(body: Record<string, unknown>, saved?: Extract<Credential, { type: "card" }>): Extract<NewCredential, { type: "card" }> {
  const title = titleField(body["title"]);
  const number = stringField(body["number"], "number").trim();
  if (number !== saved?.number && !validCardNumber(number)) throw invalid("invalid card number");
  const expiry = parseCardExpiry(stringField(body["expiry"], "expiry"));
  if (expiry === null) throw invalid("invalid expiry: use MM/YY or MM/YYYY");
  const same = expiry.month === saved?.month && expiry.year === saved.year;
  if (!same && cardExpired(expiry)) throw invalid("the card has expired");
  const cvv = stringField(body["cvv"], "cvv").trim();
  if (!/^\d{3,4}$/.test(cvv)) throw invalid("invalid CVV");
  // Older clients still send a domain; a card belongs to no site.
  return { type: "card", title, number: number.replace(/[\s-]/g, ""), month: expiry.month, year: expiry.year, cvv };
}

/** What was left empty stays as it is saved. */
export function normalizeChanges(saved: Credential, body: Record<string, unknown>): NewCredential {
  const typed = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined && value !== ""));
  return saved.type === "login"
    ? normalizeLoginInput({ ...saved, ...typed })
    : normalizeCardInput({ ...saved, expiry: `${saved.month}/${saved.year}`, ...typed }, saved);
}
