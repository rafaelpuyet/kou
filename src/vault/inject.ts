// Credential injection: the real value goes in through the setter recorded before the property
// traps, then is hidden in the browser's internal slot, so `.value`, the native getter,
// `getAttribute('value')` and events only see the mask. Written back on submit / FormData.
import type { Page } from "patchright";
import type { DetectedField } from "./detector.js";
import { formatValue } from "./format.js";
import { applyProtection, PROTECTION_STATE_KEY } from "./protection.js";
import type { Credential } from "./types.js";

export interface InjectionResult {
  fieldsInjected: number;
  fieldsTotal: number;
}

export interface InjectionItem {
  selector: string;
  value: string;
}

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

export function planInjection(credential: Credential, fields: DetectedField[]): InjectionItem[] {
  const items: InjectionItem[] = [];
  for (const field of fields) {
    const value = valueForField(credential, field);
    if (value !== null && value !== "") items.push({ selector: field.selector, value });
  }
  return items;
}

/** Page globals the serialized page function reads. */
interface VaultGlobal {
  document?: Document;
  Event?: typeof Event;
  [key: symbol]: unknown;
}

/** Slice of the page-side protection state injection needs. */
interface InjectionState {
  setters?: WeakMap<Element, Record<string, (v: string) => void>>;
  nativeSetters?: WeakMap<Element, Record<string, (v: string) => void>>;
}

/** Runs in the page: uses the pre-trap setter, masks the internal value, and only then fires
 * `input`/`change`, so any listener (pre-existing or React/Vue) observes the mask. */
export function injectValuesInPage(input: InjectionItem[] | { items: InjectionItem[]; key?: string }): number {
  const g = globalThis as unknown as VaultGlobal;
  const doc = g.document;
  if (!doc) return 0;
  const items = Array.isArray(input) ? input : input.items;
  const key = Array.isArray(input) ? PROTECTION_STATE_KEY : input.key ?? PROTECTION_STATE_KEY;
  const MASKED = "••••";
  const state = g[Symbol.for(key)] as InjectionState | undefined;
  let injected = 0;
  for (const item of items) {
    const el = Array.from(doc.querySelectorAll(item.selector))[0];
    if (!el) continue;
    const setters = state?.setters;
    const nativeSetters = state?.nativeSetters;
    const setter = setters?.get(el)?.value;
    if (typeof setter === "function") {
      // Real value in through the recorded setter, mask it in the internal slot, and only then
      // fire the events: any listener observes the mask.
      setter(item.value);
      const nativeSetter = nativeSetters?.get(el)?.value;
      if (typeof nativeSetter === "function") nativeSetter(MASKED);
    } else {
      try {
        (el as HTMLInputElement).value = item.value;
      } catch {
        continue;
      }
    }
    const EventCtor = g.Event;
    if (typeof EventCtor === "function") {
      el.dispatchEvent(new EventCtor("input", { bubbles: true }));
      el.dispatchEvent(new EventCtor("change", { bubbles: true }));
    }
    injected += 1;
  }
  return injected;
}

export async function injectCredential(
  page: Page,
  credential: Credential,
  detectedFields: DetectedField[],
): Promise<InjectionResult> {
  await applyProtection(page, detectedFields);
  const items = planInjection(credential, detectedFields);
  const fieldsInjected = (await page.evaluate(injectValuesInPage, {
    items,
    key: PROTECTION_STATE_KEY,
  }, { isolatedContext: false })) as number;
  return { fieldsInjected, fieldsTotal: items.length };
}
