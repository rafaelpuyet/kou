// Field detection: the page reports raw DOM facts from a self-contained function (Playwright
// serializes it) and Node decides what is sensitive. The session model classifies first, in a
// clean context and without values; the heuristics stand in when it is unavailable or answers
// something unusable. Conservative on purpose: a missed field costs a manual fill, a wrong one
// fills the wrong box.
import type { Frame } from "patchright";

export type FieldType = "identifier" | "password" | "card-number" | "card-expiry" | "card-cvv";

export interface DetectedField {
  selector: string;
  fieldType: FieldType;
  inputType: string;
  /** Select options: values and labels. */
  options?: Array<{ value: string; label: string }>;
  /** Accepted format hints, used to choose "MM/YY" vs "MM/YYYY" vs "MMYY". */
  placeholder?: string;
  pattern?: string;
  /** An expiry split in two boxes: which half this one takes, and how long it may be. */
  part?: "month" | "year";
  maxLength?: number;
}

/** Raw facts about one input/select, read inside the page. */
export interface RawField {
  selector: string;
  tag: string;
  type: string;
  autocomplete: string;
  name: string;
  id: string;
  placeholder: string;
  pattern: string;
  options: Array<{ value: string; label: string }>;
  /** -1 when the page sets no limit. */
  maxLength: number;
  /** Index of the nearest ancestor <form> (-1 when none). */
  form: number;
}

/** Page globals the serialized page functions read. */
interface VaultGlobal {
  document?: Document;
}

/** Runs in the page, self-contained: Playwright serializes this function, so it may not
 * reference anything from module scope. */
export function collectRawFields(): RawField[] {
  const g = globalThis as unknown as VaultGlobal;
  const doc = g.document;
  if (!doc) return [];
  const all: Element[] = Array.from(doc.querySelectorAll("input, select"));
  const forms: HTMLFormElement[] = [];

  // A CSS identifier may not start with a digit, so `#1pass` is a SyntaxError that aborts the
  // whole querySelectorAll. `CSS.escape` handles it when present; the fallback escapes the
  // leading digit the same way (`\31 pass`).
  const cssEscape = (v: string): string => {
    const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
    if (css && typeof css.escape === "function") return css.escape(v);
    const escaped = v.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
    return escaped.replace(/^(\d)/, "\\3$1 ");
  };
  const cssAttr = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  const formIndex = (el: Element): number => {
    let node = el.parentElement;
    while (node) {
      if (node.tagName === "FORM") {
        let i = forms.indexOf(node as HTMLFormElement);
        if (i < 0) {
          i = forms.length;
          forms.push(node as HTMLFormElement);
        }
        return i;
      }
      node = node.parentElement;
    }
    return -1;
  };

  const buildSelector = (el: Element): string => {
    const id = el.getAttribute("id");
    if (id) {
      const dup = all.filter((e) => e.getAttribute("id") === id).length;
      if (dup === 1) return `#${cssEscape(id)}`;
    }
    const name = el.getAttribute("name");
    if (name) {
      const dup = all.filter((e) => e.getAttribute("name") === name).length;
      if (dup === 1) return `${el.tagName.toLowerCase()}[name="${cssAttr(name)}"]`;
    }
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node.nodeType === 1 && node.tagName !== "HTML") {
      const current: Element = node;
      const tag = current.tagName.toLowerCase();
      const parent: Element | null = current.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const siblings = Array.from(parent.children).filter((c) => c.tagName === current.tagName);
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(current) + 1})` : tag);
      node = parent;
    }
    return parts.join(" > ");
  };

  return all.map((el) => {
    const tag = el.tagName.toLowerCase();
    let options: Array<{ value: string; label: string }> = [];
    if (tag === "select" && (el as HTMLSelectElement).options) {
      options = Array.from((el as HTMLSelectElement).options).map((o) => ({
        value: o.value ?? "",
        label: (o.textContent ?? "").trim(),
      }));
    }
    return {
      selector: buildSelector(el),
      tag,
      type: tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "",
      autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase(),
      name: el.getAttribute("name") || "",
      id: el.getAttribute("id") || "",
      placeholder: el.getAttribute("placeholder") || "",
      pattern: el.getAttribute("pattern") || "",
      options,
      maxLength: (el as HTMLInputElement).maxLength ?? -1,
      form: formIndex(el),
    };
  });
}

const NON_TEXT_INPUTS = new Set(["hidden", "submit", "button", "checkbox", "radio", "file", "image", "reset"]);

const PASSWORD_RE = /(password|passwd|pwd|contrasena)/;
const CARD_NUMBER_RE = /(ccnumber|ccnum|cardnumber|cardnum|creditcardnumber|creditcardnum|numerotarjeta|numerodetarjeta|tarjetanumero)/;
const CVV_RE = /(cvv|cvc|csc|cvn|securitycode|cardsecurity|securitynumber|codigoseguridad|codseguridad|codigodeseguridad)/;
const EXPIRY_RE = /(expiry|expiration|expir\w*|expdate|ccexp|expmonth|expyear|vencimiento|fechaexpiracion)/;
const IDENTIFIER_RE = /(username|useremail|userid|userlogin|loginid|loginname|identifier|identificador|email|correo|nickname)/;

const EXACT_IDENTIFIER = new Set(["user", "mail", "login", "nick", "usuario", "correo"]);
const EXACT_EXPIRY = new Set(["exp", "expiry", "expmonth", "expyear", "mesexpiracion", "anoexpiracion"]);
const EXACT_CARD_NUMBER = new Set(["pan"]);

function compact(v: string): string {
  return v.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
}

function anyKey(keys: string[], re: RegExp): boolean {
  return keys.some((k) => k !== "" && re.test(k));
}

/** Null when nothing marks the field as sensitive. */
export function classifyField(raw: RawField): FieldType | null {
  const tag = raw.tag.toLowerCase();
  if (tag !== "input" && tag !== "select") return null;
  const type = raw.type.toLowerCase();
  if (tag === "input" && NON_TEXT_INPUTS.has(type)) return null;

  const ac = new Set(raw.autocomplete.split(/\s+/).map((t) => t.trim()).filter(Boolean));
  const name = compact(raw.name);
  const id = compact(raw.id);
  const keys = [name, id];

  if (tag === "input") {
    if (type === "password") return "password";
    if (ac.has("current-password") || ac.has("new-password")) return "password";
  }
  if (anyKey(keys, PASSWORD_RE)) return "password";

  if (ac.has("cc-number") || EXACT_CARD_NUMBER.has(name) || EXACT_CARD_NUMBER.has(id) || anyKey(keys, CARD_NUMBER_RE)) {
    return "card-number";
  }
  if (ac.has("cc-csc") || anyKey(keys, CVV_RE)) return "card-cvv";
  if (ac.has("cc-exp") || ac.has("cc-exp-month") || ac.has("cc-exp-year") || ac.has("cc-exp-date")) {
    return "card-expiry";
  }
  if (EXACT_EXPIRY.has(name) || EXACT_EXPIRY.has(id) || anyKey(keys, EXPIRY_RE)) return "card-expiry";

  if (tag === "input" && type === "email") return "identifier";
  if (ac.has("username") || ac.has("email") || ac.has("nickname")) return "identifier";
  if (EXACT_IDENTIFIER.has(name) || EXACT_IDENTIFIER.has(id) || anyKey(keys, IDENTIFIER_RE)) return "identifier";

  return null;
}

const MONTH_LABELS = new Set([
  "jan", "january", "feb", "february", "mar", "march", "apr", "april", "may", "jun", "june",
  "jul", "july", "aug", "august", "sep", "sept", "september", "oct", "october", "nov", "november",
  "dec", "december",
  "ene", "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre",
  "setiembre", "octubre", "noviembre", "diciembre",
  "janeiro", "fevereiro", "marco", "maio", "junho", "julho", "setembro", "outubro", "novembro", "dezembro",
]);

function monthOptionCount(options: Array<{ value: string; label: string }>): number {
  let n = 0;
  for (const o of options) {
    const value = compact(o.value);
    const label = compact(o.label);
    if (MONTH_LABELS.has(value) || MONTH_LABELS.has(label)) n += 1;
    else if (/^(0?[1-9]|1[0-2])$/.test(value) || /^(0?[1-9]|1[0-2])$/.test(label)) n += 1;
  }
  return n;
}

function yearOptionCount(options: Array<{ value: string; label: string }>): number {
  let n = 0;
  for (const o of options) {
    if (/^(19|20)\d{2}$/.test(o.value.trim()) || /^(19|20)\d{2}$/.test(o.label.trim())) n += 1;
  }
  return n;
}

/** Only expiry when a card-number field shares the form, which keeps birthday pickers out. */
function looksLikeExpiry(raw: RawField): boolean {
  if (raw.tag === "select") {
    if (monthOptionCount(raw.options) >= 6 || yearOptionCount(raw.options) >= 3) return true;
  }
  const name = compact(raw.name);
  const id = compact(raw.id);
  return ["mm", "yy", "month", "year", "mes", "ano", "expmonth", "expyear"].includes(name) ||
    ["mm", "yy", "month", "year", "mes", "ano", "expmonth", "expyear"].includes(id);
}

function expiryPart(raw: RawField): "month" | "year" | undefined {
  if (raw.autocomplete.includes("cc-exp-month")) return "month";
  if (raw.autocomplete.includes("cc-exp-year")) return "year";
  const keys = [compact(raw.name), compact(raw.id)];
  const month = keys.some((key) => /month|^mm$|^mes|mes$/.test(key));
  const year = keys.some((key) => /year|^yy(yy)?$|^ano|ano$/.test(key));
  return month === year ? undefined : month ? "month" : "year";
}

export function toDetected(raw: RawField, fieldType: FieldType): DetectedField {
  const part = fieldType === "card-expiry" ? expiryPart(raw) : undefined;
  return {
    selector: raw.selector,
    fieldType,
    inputType: raw.tag,
    ...(raw.options.length > 0 ? { options: raw.options } : {}),
    ...(part !== undefined ? { part } : {}),
    ...(raw.maxLength > 0 ? { maxLength: raw.maxLength } : {}),
    ...(raw.placeholder !== "" ? { placeholder: raw.placeholder } : {}),
    ...(raw.pattern !== "" ? { pattern: raw.pattern } : {}),
  };
}

/** One type per field, in order; null means not sensitive. */
function classifyFields(raw: RawField[], modelTypes?: ReadonlyArray<FieldType | null>): Array<FieldType | null> {
  const classified = raw.map((f, i) => modelTypes?.[i] ?? classifyField(f));
  const cardForms = new Set<number>();
  let cardAnywhere = false;
  raw.forEach((f, i) => {
    if (classified[i] !== "card-number") return;
    cardAnywhere = true;
    if (f.form >= 0) cardForms.add(f.form);
  });
  const cardContext = (f: RawField): boolean => (f.form >= 0 ? cardForms.has(f.form) : cardAnywhere);

  // Expiry without a name that says so: only next to a card number, which keeps birthdays out.
  return raw.map((f, i) => classified[i] ?? (cardContext(f) && looksLikeExpiry(f) ? "card-expiry" : null));
}

/** What the classifier sees: what the page declares, never a value. */
export interface FieldFacts {
  index: number;
  tag: string;
  type: string;
  autocomplete: string;
  name: string;
  id: string;
  placeholder: string;
  pattern: string;
  options: Array<{ value: string; label: string }>;
}

export function fieldFacts(raw: RawField[]): FieldFacts[] {
  return raw.map((f, index) => ({
    index,
    tag: f.tag,
    type: f.type,
    autocomplete: f.autocomplete,
    name: f.name,
    id: f.id,
    placeholder: f.placeholder,
    pattern: f.pattern,
    options: f.options,
  }));
}

/** One verdict per field, in order; `null` means "not sensitive". Null array = unusable answer. */
export type FieldClassifier = (
  facts: FieldFacts[],
  kind?: "login" | "card",
) => Promise<Array<FieldType | null> | null>;

/** A frame from another site runs in its own process, which the page's init script does not reach. */
export async function prepareFrame(frame: Frame): Promise<void> {
  await frame.evaluate("globalThis.__name ??= (fn) => fn;", undefined, { isolatedContext: false });
}

export async function detectFields(
  frame: Frame,
  classify?: FieldClassifier,
  kind?: "login" | "card",
): Promise<{ raw: RawField[]; types: Array<FieldType | null> }> {
  await prepareFrame(frame);
  const raw = (await frame.evaluate(collectRawFields, undefined, { isolatedContext: false })) as RawField[];
  if (classify !== undefined && raw.length > 0) {
    const answer = await classify(fieldFacts(raw), kind).catch(() => null);
    // A short or long answer means it answered about something else: heuristics decide instead.
    if (answer !== null && answer.length === raw.length) return { raw, types: classifyFields(raw, answer) };
  }
  return { raw, types: classifyFields(raw) };
}
