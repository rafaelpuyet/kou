// Types the credential into its fields the way a person does, so any page accepts it. Nothing
// about a value leaves this file: a field either kept it or it did not.
import type { ElementHandle } from "patchright";
import type { DetectedField } from "./detector.js";
import { formatValue } from "./format.js";
import type { Credential } from "./types.js";

const FIELD_TIMEOUT_MS = 5_000;
/** A page may reformat or reject what was typed on its next render. */
const SETTLE_MS = 60;

/** Picks the credential value a field wants, already formatted for it. */
export function valueForField(credential: Credential, field: DetectedField): string | null {
  if (credential.type === "login") {
    if (field.fieldType === "identifier") return credential.identifier;
    if (field.fieldType === "password") return credential.password;
    return null;
  }
  if (field.fieldType === "card-number") return credential.number;
  if (field.fieldType === "card-cvv") return credential.cvv;
  if (field.fieldType === "card-expiry") return formatValue({ month: credential.month, year: credential.year }, field);
  return null;
}

/** The page may group or reformat a number or a user name, never a password. */
async function kept(handle: ElementHandle, value: string, field: DetectedField): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  const now = await handle.inputValue();
  if (now === value) return true;
  const bare = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return field.fieldType !== "password" && bare(value) !== "" && bare(now) === bare(value);
}

/** False when the page did not take the value; what it kept of it is erased. */
export async function typeIntoField(handle: ElementHandle, field: DetectedField, value: string): Promise<boolean> {
  const timeout = { timeout: FIELD_TIMEOUT_MS };
  try {
    if (field.inputType === "select") {
      await handle.selectOption(value, timeout);
      return await kept(handle, value, field);
    }
    await handle.fill(value, timeout);
    if (await kept(handle, value, field)) return true;
    // Some masked inputs only listen to the keyboard.
    await handle.fill("", timeout);
    await handle.type(value, timeout);
    if (await kept(handle, value, field)) return true;
  } catch {
    // The browser quotes the value in its error, so the error stays here.
  }
  if (field.inputType !== "select") await handle.fill("", timeout).catch(() => undefined);
  return false;
}
