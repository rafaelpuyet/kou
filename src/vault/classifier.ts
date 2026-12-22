// The model reads what the page declares (never a value) and answers one verdict per field.
// The answer is parsed strictly: anything unusable returns null and the heuristics decide.
import type { FieldFacts, FieldType } from "./detector.js";

export const FIELD_VERDICT_INSTRUCTION = [
  "You classify the fields of a web page so a credential can be filled into the right boxes.",
  "You only read the facts you are given: tags, types, names, placeholders, patterns and options.",
  "You never see a value and you never write to the page.",
  "Answer with a JSON array and nothing else: one entry per field, in the order given.",
  "Each entry is one of: \"identifier\", \"password\", \"card-number\", \"card-expiry\", \"card-cvv\", \"none\".",
  "Use \"none\" for search boxes, newsletter inputs, checkboxes, hidden fields and anything that is",
  "not one of the four credential kinds. Prefer \"none\" when a field is ambiguous: filling the",
  "wrong box is worse than leaving one empty.",
].join(" ");

/** What is about to be filled: a login looks for identity and password, a card for its numbers. */
export type FillKind = "login" | "card";

export function buildFieldVerdictPrompt(facts: readonly FieldFacts[], kind?: FillKind): string {
  const target =
    kind === "card"
      ? "The value to fill is a payment card: card number, expiry date and security code, plus the cardholder identifier when the page asks for it."
      : kind === "login"
        ? "The value to fill is a saved login: the identifier (user, email or account) and the password."
        : "The value to fill is a saved credential.";
  return `Credential: ${target}\nFields:\n${JSON.stringify(facts, null, 2)}\n\nAnswer only with the JSON array.`;
}

const VERDICT_ALIASES: Record<string, FieldType> = {
  identifier: "identifier",
  username: "identifier",
  email: "identifier",
  user: "identifier",
  login: "identifier",
  password: "password",
  pass: "password",
  "card-number": "card-number",
  cardnumber: "card-number",
  "card-number-field": "card-number",
  "card-expiry": "card-expiry",
  expiry: "card-expiry",
  expiration: "card-expiry",
  "card-cvv": "card-cvv",
  cvv: "card-cvv",
  cvc: "card-cvv",
  securitycode: "card-cvv",
};

/** Normalizes one entry; undefined means "not sensitive" (none). */
function toVerdict(value: unknown): FieldType | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase().replaceAll("_", "-").replaceAll(" ", "");
  if (key === "" || key === "none" || key === "no" || key === "null") return null;
  return VERDICT_ALIASES[key] ?? VERDICT_ALIASES[key.replaceAll("-", "")] ?? undefined;
}

/** Strict parse: the answer must cover every field, or it is unusable. */
export function parseFieldVerdicts(text: string, expected: number): Array<FieldType | null> | null {
  const body = (text ?? "").trim();
  if (body === "") return null;
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== expected) return null;
  const out: Array<FieldType | null> = [];
  for (const entry of parsed) {
    const verdict = toVerdict(entry);
    if (verdict === undefined) return null;
    out.push(verdict);
  }
  return out;
}
