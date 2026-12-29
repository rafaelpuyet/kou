// Finds where a credential may be typed, always in visible fields. A login stays in its site: the
// page or a frame of the same site, in a form that posts there. A card belongs to no site, so it may
// go to a payment provider, but to a single receiver that the person sees before approving.
import type { ElementHandle, Frame, Page } from "patchright";
import { extractBaseDomain } from "./crypto.js";
import { classifyField, detectFields, type DetectedField, type FieldClassifier, type FieldType, type RawField, toDetected } from "./detector.js";

export interface FieldTarget {
  frame: Frame;
  field: DetectedField;
  handle: ElementHandle;
}

/** `receiver` is who gets the values when it is not the page's own site. */
export type Located = { targets: FieldTarget[]; receiver?: string } | { error: string };

interface Candidate extends FieldTarget {
  raw: RawField;
  index: number;
  /** Empty when it is the page's own site. */
  receiver: string;
}

const TEXT_INPUTS = new Set(["text", "tel", "number", "email"]);

/** Runs in an isolated world, out of the page's reach: is it really visible, and where does its form post? */
export function inspectField(el: Element): { shown: boolean; sends: string[] } {
  const box = el.getBoundingClientRect();
  let opacity = 1;
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  const shown =
    el.checkVisibility({ visibilityProperty: true }) && opacity > 0.1 &&
    box.width > 4 && box.height > 4 &&
    box.right + scrollX > 0 && box.bottom + scrollY > 0 && box.left + scrollX < document.documentElement.scrollWidth;
  const form = (el as HTMLInputElement).form ?? null;
  // Read through the prototype: a field named `action` or `getAttribute` would answer for the form.
  const targets = form === null ? [] : [
    Element.prototype.getAttribute.call(form, "action"),
    ...Array.from(document.querySelectorAll<HTMLButtonElement>("[formaction]"))
      .filter((button) => button.form === form)
      .map((button) => button.getAttribute("formaction")),
  ];
  return {
    shown,
    sends: targets.flatMap((target) => {
      if (target === null || target.trim() === "" || /^\s*javascript:/i.test(target)) return [];
      try {
        return [new URL(target, document.baseURI).href];
      } catch {
        return [];
      }
    }),
  };
}

/** A frame without an address of its own belongs to the page that wrote it. */
function addressOf(frame: Frame): string {
  let owner: Frame | null = frame;
  while (owner?.url().startsWith("about:")) owner = owner.parentFrame();
  return owner?.url() ?? "";
}

function isEncrypted(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  return protocol === "https:" || /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname);
}

/** A router or a server at home rarely has a certificate, and its traffic stays there. */
function isHome(address: string): boolean {
  return URL.canParse(address) && /^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(new URL(address).hostname);
}

async function frameShown(frame: Frame): Promise<boolean> {
  for (let node = frame; node.parentFrame() !== null; node = node.parentFrame() as Frame) {
    const element = await node.frameElement().catch(() => null);
    if (element === null || !(await element.evaluate(inspectField)).shown) return false;
  }
  return true;
}

/** One password box and the user name that goes with it: a page can also hold a sign-up form or a
 * newsletter box, and those must stay empty. */
function pickLogin(fields: Candidate[], spare: Candidate[]): Candidate[] {
  const passwords = fields.filter((item) => item.field.fieldType === "password");
  const password = passwords.find((item) => !item.raw.autocomplete.includes("new-password")) ?? passwords[0];
  const identifiers = fields.filter((item) => item.field.fieldType === "identifier");
  if (password === undefined) return identifiers.slice(0, 1);
  const together = (item: Candidate): boolean => item.frame === password.frame && item.raw.form === password.raw.form;
  const before = (item: Candidate): boolean => item.index < password.index;
  const identifier =
    identifiers.filter((item) => together(item) && before(item)).at(-1) ??
    spare.filter((item) => together(item) && before(item)).at(-1) ??
    identifiers.find(together);
  return identifier === undefined ? [password] : [identifier, password];
}

/** The page's own fields first; otherwise the one provider that holds them. Null when there are several. */
function pickCard(fields: Candidate[]): Candidate[] | null {
  const own = fields.filter((item) => item.receiver === "");
  const others = fields.filter((item) => item.receiver !== "");
  const holdsNumber = (items: Candidate[]): boolean => items.some((item) => item.field.fieldType === "card-number");
  if (holdsNumber(own) || others.length === 0) return own;
  if (new Set(others.map((item) => item.receiver)).size > 1) return null;
  return holdsNumber(others) || own.length === 0 ? others : own;
}

export async function locateFields(
  page: Page,
  kind: "login" | "card",
  site: string,
  classify?: FieldClassifier,
): Promise<Located> {
  const fields: Candidate[] = [];
  const spare: Candidate[] = [];
  let hidden = false;
  let foreignForm = "";
  let foreignFrame = "";
  let exposed = "";
  let several = false;
  const wanted = (type: DetectedField["fieldType"] | null): boolean =>
    type !== null && (kind === "card" ? type.startsWith("card-") : !type.startsWith("card-"));
  for (const frame of page.frames()) {
    const address = addressOf(frame);
    const own = extractBaseDomain(address) === site;
    const { raw, types } = await detectFields(frame, own ? classify : undefined, kind).catch(() => ({ raw: [], types: [] }));
    if (raw.length === 0) continue;
    if (!own) {
      if (!types.some(wanted)) continue;
      if (kind === "login") {
        foreignFrame = extractBaseDomain(address) || "another site";
        continue;
      }
    }
    const visibleFrame = await frameShown(frame);
    for (const [index, item] of raw.entries()) {
      const type = types[index] ?? null;
      const text = kind === "login" && type === null && item.tag === "input" && TEXT_INPUTS.has(item.type) && classifyField(item) === null;
      if (!wanted(type) && !text) continue;
      const handle = await frame.$(item.selector);
      if (handle === null) continue;
      const { shown, sends } = await handle.evaluate(inspectField);
      if (!shown || !visibleFrame) {
        hidden ||= !text;
        continue;
      }
      const found = { frame, handle, raw: item, index, receiver: "" };
      if (kind === "card") {
        const route = [address, ...sends];
        const open = route.find((step) => !isEncrypted(step));
        const others = new Set(route.map(extractBaseDomain).filter((domain) => domain !== site));
        if (open !== undefined) exposed = extractBaseDomain(open) || "another address";
        else if (others.size > 1 || others.has("")) several = true;
        else fields.push({ ...found, receiver: [...others][0] ?? "", field: toDetected(item, type as FieldType) });
        continue;
      }
      const outside = sends.find((target) => extractBaseDomain(target) !== site);
      if (outside !== undefined) {
        if (!text) foreignForm = extractBaseDomain(outside) || "another address";
        continue;
      }
      const open = [address, ...sends].find((step) => !isEncrypted(step) && !isHome(step));
      if (open !== undefined) {
        if (!text) exposed = extractBaseDomain(open) || "another address";
        continue;
      }
      (text ? spare : fields).push({ ...found, field: toDetected(item, type ?? "identifier") });
    }
  }
  const picked = kind === "login" ? pickLogin(fields, spare) : pickCard(fields);
  const targets = picked ?? [];
  // A card number left out for its receiver must not end in a fill of the rest.
  const complete = kind === "login" || targets.some((item) => item.field.fieldType === "card-number") || (exposed === "" && !several);
  if (targets.length > 0 && complete) {
    const receiver = targets[0]?.receiver ?? "";
    return receiver === "" ? { targets } : { targets, receiver };
  }
  if (picked === null || several) {
    return { error: "not filled: the card fields on this page belong to several sites. Use browser handoff so the person decides" };
  }
  if (exposed !== "") return { error: `not filled: the ${kind} would travel to ${exposed} without encryption (no https)` };
  if (foreignForm !== "") {
    return { error: `not filled: this form sends its data to ${foreignForm}, not to ${site}. Use browser handoff so the person decides` };
  }
  if (foreignFrame !== "") {
    return { error: `not filled: the ${kind} fields are inside a frame of ${foreignFrame}, not of ${site}. Use browser handoff` };
  }
  if (hidden) return { error: "not filled: the only credential fields on this page are invisible" };
  return { error: `no ${kind} fields on this page; open the page that asks for them and call fill again` };
}
