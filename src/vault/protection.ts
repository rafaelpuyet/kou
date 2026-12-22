// Four-layer field protection, all through Playwright. Page-side functions are self-contained
// because Playwright serializes them; state lives on `globalThis` under a private Symbol key, so
// page scripts cannot reach it by a well-known name.
import { randomBytes } from "node:crypto";
import type { Page } from "patchright";
import type { DetectedField } from "./detector.js";

export const OVERLAY_CSS =
  ".kou-vault-overlay{position:fixed;background:#888;z-index:2147483647;pointer-events:none;border-radius:2px;}";

/** Private per-process key for the page-side state: `Symbol.for` is stable across separate
 * `page.evaluate` calls, the random suffix keeps page scripts from guessing it. */
export const PROTECTION_STATE_KEY = `kou-protection-${randomBytes(16).toString("hex")}`;

/** Page globals the serialized page functions read and write. */
interface VaultGlobal {
  document?: Document;
  MutationObserver?: typeof MutationObserver;
  FormData?: typeof FormData;
  Event?: typeof Event;
  setTimeout?: typeof setTimeout;
  queueMicrotask?: typeof queueMicrotask;
  [key: symbol]: unknown;
}

/** Everything the page-side protection keeps between `page.evaluate` calls. */
interface ProtectionPageState {
  doc: Document;
  fields: DetectedField[];
  elements: Element[];
  overlays: HTMLElement[];
  overlayKeys: Set<string>;
  originals: WeakMap<Element, Record<string, PropertyDescriptor | null>>;
  readers: WeakMap<Element, Record<string, () => string>>;
  setters: WeakMap<Element, Record<string, (v: string) => void>>;
  nativeSetters: WeakMap<Element, Record<string, (v: string) => void>>;
  attrGetters: WeakMap<Element, (name: string) => string | null>;
  trapped: WeakSet<Element>;
  forms: HTMLFormElement[];
  submitHandlers: WeakMap<HTMLFormElement, () => void>;
  observer: MutationObserver | null;
  formDataWrapped: boolean;
  origFormData: typeof FormData | null;
}

interface InstallInput {
  fields: DetectedField[];
  key?: string;
}

/** Runs in the page: type masking, overlays, property traps, a submit handoff and a MutationObserver. */
export function installProtectionInPage(input: DetectedField[] | InstallInput): void {
  const g = globalThis as unknown as VaultGlobal;
  const doc = g.document;
  if (!doc) return;
  const fields = Array.isArray(input) ? input : input.fields;
  const key = Array.isArray(input) ? PROTECTION_STATE_KEY : input.key ?? PROTECTION_STATE_KEY;
  const STATE = Symbol.for(key);
  const MASKED = "••••";
  const PROPERTIES = ["value", "textContent", "innerText", "innerHTML"];

  const previous = g[STATE] as ProtectionPageState | undefined;
  const state: ProtectionPageState =
    previous && previous.doc === doc
      ? previous
      : {
          doc,
          fields: [],
          elements: [],
          overlays: [],
          overlayKeys: new Set<string>(),
          originals: new WeakMap(),
          readers: new WeakMap(),
          setters: new WeakMap(),
          nativeSetters: new WeakMap(),
          attrGetters: new WeakMap(),
          trapped: new WeakSet(),
          forms: [],
          submitHandlers: new WeakMap(),
          observer: null,
          formDataWrapped: false,
          origFormData: null,
        };
  if (previous && previous !== state && previous.observer) {
    try {
      previous.observer.disconnect();
    } catch {
      // the old document is gone
    }
  }
  g[STATE] = state;
  state.fields = fields;

  // After injection the DOM's internal value holds the mask and the real value lives only in the
  // `readers` closures; these helpers write it back for a real submission and re-mask right after.
  const writeBack = (el: Element): void => {
    const readers = state.readers.get(el);
    const native = state.nativeSetters.get(el);
    if (!readers || !native) return;
    for (const prop of Object.keys(readers)) native[prop](readers[prop]());
  };
  const reMask = (el: Element): void => {
    const native = state.nativeSetters.get(el);
    if (!native) return;
    for (const prop of Object.keys(native)) native[prop](MASKED);
  };
  const writeBackAll = (): void => {
    for (const el of state.elements) writeBack(el);
  };
  const reMaskAll = (): void => {
    for (const el of state.elements) reMask(el);
  };

  /** Restore original property descriptors and remove the element from tracked state. */
  const untrap = (el: Element): void => {
    if (!state.trapped.has(el)) return;
    state.trapped.delete(el);
    const originals = state.originals.get(el);
    if (originals) {
      for (const [prop, desc] of Object.entries(originals)) {
        if (desc === null) { try { delete (el as unknown as Record<string, unknown>)[prop]; } catch { /* noop */ } }
        else { try { Object.defineProperty(el, prop, desc); } catch { /* noop */ } }
      }
    }
    const origGet = state.attrGetters.get(el);
    if (origGet) { el.getAttribute = origGet; state.attrGetters.delete(el); }
    try { el.removeAttribute("data-kou-protected"); } catch { /* noop */ }
    state.originals.delete(el);
    state.readers.delete(el);
    state.setters.delete(el);
    state.nativeSetters.delete(el);
  };

  /** Remove all overlays from the DOM. */
  const removeOverlays = (): void => {
    for (const div of state.overlays) { try { div.remove(); } catch { /* noop */ } }
    state.overlays = [];
    state.overlayKeys.clear();
  };

  /** Full teardown: untrap all elements, remove overlays, disconnect observer, restore FormData. */
  const teardown = (): void => {
    for (const el of [...state.elements]) untrap(el);
    state.elements = [];
    removeOverlays();
    for (const form of state.forms) {
      const handler = state.submitHandlers.get(form);
      if (handler) { try { form.removeEventListener("submit", handler, true); } catch { /* noop */ } }
    }
    state.forms = [];
    if (state.observer) { try { state.observer.disconnect(); } catch { /* noop */ } state.observer = null; }
    if (state.formDataWrapped && state.origFormData) {
      g.FormData = state.origFormData;
      state.formDataWrapped = false;
      state.origFormData = null;
    }
    state.fields = [];
  };

  /** Check if any protected element was removed from the DOM; if all gone, full teardown. */
  const sweepRemoved = (): void => {
    const stillLive: Element[] = [];
    for (const el of state.elements) {
      if (doc.contains(el)) { stillLive.push(el); }
      else { untrap(el); }
    }
    state.elements = stillLive;
    if (state.elements.length === 0) teardown();
  };

  const onFormSubmit = (): void => {
    writeBackAll();
    // The browser serializes the form after the event dispatch: re-mask on the next task so
    // synchronous submit listeners never observe plaintext longer than the default action.
    if (typeof g.setTimeout === "function") g.setTimeout(() => reMaskAll(), 0);
    else if (typeof g.queueMicrotask === "function") g.queueMicrotask(() => reMaskAll());
  };
  const registerForm = (el: Element): void => {
    let form: HTMLFormElement | null = null;
    try {
      form = (el as HTMLInputElement).form ?? (typeof el.closest === "function" ? (el.closest("form") as HTMLFormElement | null) : null);
    } catch {
      form = null;
    }
    if (!form || typeof form.addEventListener !== "function") return;
    if (state.submitHandlers.has(form)) return;
    state.submitHandlers.set(form, onFormSubmit);
    state.forms.push(form);
    form.addEventListener("submit", onFormSubmit, true);
  };

  const maskType = (el: Element): void => {
    if (el.tagName === "INPUT" && el.getAttribute("type") !== "password") {
      el.setAttribute("type", "password");
    }
    el.setAttribute("data-kou-protected", "1");
  };

  const trap = (el: Element): void => {
    if (state.trapped.has(el)) return;
    state.trapped.add(el);
    state.elements.push(el);
    const originals: Record<string, PropertyDescriptor | null> = {};
    const readers: Record<string, () => string> = {};
    const setters: Record<string, (v: string) => void> = {};
    const nativeSetters: Record<string, (v: string) => void> = {};
    for (const prop of PROPERTIES) {
      const own = Object.getOwnPropertyDescriptor(el, prop);
      let inherited: PropertyDescriptor | undefined;
      let proto = Object.getPrototypeOf(el) as object | null;
      while (proto && !inherited) {
        inherited = Object.getOwnPropertyDescriptor(proto, prop);
        proto = Object.getPrototypeOf(proto) as object | null;
      }
      const desc = own ?? inherited;
      if (!desc) continue;
      let real: string = desc.get ? desc.get.call(el) : desc.value;
      const nativeSet = (v: string): void => {
        if (desc.set) {
          desc.set.call(el, v);
        } else {
          Object.defineProperty(el, prop, {
            value: v,
            writable: true,
            configurable: true,
            enumerable: desc.enumerable ?? true,
          });
        }
      };
      originals[prop] = own ?? null;
      readers[prop] = () => real;
      nativeSetters[prop] = nativeSet;
      setters[prop] = (v: string) => {
        real = v;
        nativeSet(v);
      };
      Object.defineProperty(el, prop, {
        configurable: true,
        enumerable: desc.enumerable ?? false,
        get() {
          return MASKED;
        },
        set(v: string) {
          real = v;
          nativeSet(v);
        },
      });
    }
    state.originals.set(el, originals);
    state.readers.set(el, readers);
    state.setters.set(el, setters);
    state.nativeSetters.set(el, nativeSetters);
    // `getAttribute('value')` bypasses the property trap, so it is masked too. The native getter
    // lowercases the qualified name, so the override must fold case first or `VALUE` would read
    // the real attribute.
    if (!state.attrGetters.has(el) && typeof el.getAttribute === "function") {
      const origGetAttribute = el.getAttribute.bind(el);
      state.attrGetters.set(el, origGetAttribute);
      el.getAttribute = (name: string) => {
        if (name.toLowerCase() === "value") return MASKED;
        return origGetAttribute(name);
      };
    }
    registerForm(el);
  };

  const addOverlay = (key: string, box: { x: number; y: number; width: number; height: number }): void => {
    if (box.width === 0 && box.height === 0) return;
    // Protection is applied more than once, so the same field must not stack overlays.
    if (state.overlayKeys.has(key)) return;
    state.overlayKeys.add(key);
    const div = doc.createElement("div");
    div.className = "kou-vault-overlay";
    div.setAttribute("data-kou-overlay", "1");
    div.style.position = "fixed";
    div.style.left = `${box.x}px`;
    div.style.top = `${box.y}px`;
    div.style.width = `${box.width}px`;
    div.style.height = `${box.height}px`;
    div.style.background = "#888";
    div.style.zIndex = "2147483647";
    div.style.pointerEvents = "none";
    doc.body.appendChild(div);
    state.overlays.push(div);
  };

  const protectElement = (el: Element): void => {
    maskType(el);
    trap(el);
  };

  for (const field of fields) {
    for (const el of Array.from(doc.querySelectorAll(field.selector))) protectElement(el);
    addOverlay(field.selector, field.box);
  }

  // Compact re-detection for observer callbacks: new nodes can appear later, and classification
  // must not round-trip to Node from here.
  const miniDetect = (el: Element): boolean => {
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "input" && tag !== "select") return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (tag === "input" && type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (/^(cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|username|email|current-password|new-password)$/.test(ac)) {
      return true;
    }
    const key = `${el.getAttribute("name") || ""} ${el.getAttribute("id") || ""}`
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    return /(password|passwd|pwd|username|useremail|userid|email|loginid|identifier|correo|ccnumber|ccnum|cardnumber|cardnum|cvv|cvc|csc|expir|ccexp|expdate)/.test(key);
  };

  const MO = g.MutationObserver;
  if (MO && state.observer === null) {
    const observer = new MO((mutations: MutationRecord[]) => {
      // Sweep removed nodes first: if a SPA navigated away, teardown before re-protecting.
      let hasRemovals = false;
      for (const mutation of mutations) {
        if (mutation.removedNodes.length > 0) { hasRemovals = true; break; }
      }
      if (hasRemovals) sweepRemoved();
      // After teardown, no point re-applying to gone fields.
      if (state.elements.length === 0 && state.fields.length === 0) return;
      for (const field of state.fields) {
        for (const el of Array.from(doc.querySelectorAll(field.selector))) protectElement(el);
      }
      for (const mutation of mutations) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node.nodeType !== 1) continue;
          const el = node as Element;
          const candidates: Element[] = typeof el.matches === "function" && el.matches("input, select")
            ? [el]
            : Array.from(el.querySelectorAll("input, select"));
          for (const candidate of candidates) {
            if (!miniDetect(candidate) || state.trapped.has(candidate)) continue;
            protectElement(candidate);
            const rect = typeof candidate.getBoundingClientRect === "function" ? candidate.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
            addOverlay(`mini:${state.elements.length}`, rect);
          }
        }
      }
    });
    observer.observe(doc.body ?? doc.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["type"],
    });
    state.observer = observer;
  }

  // `new FormData(form)` reads the internal slots, bypassing every JS trap.
  // Write the real values in first, build the FormData, then re-mask.
  if (typeof g.FormData === "function" && !state.formDataWrapped) {
    const OrigFormData = g.FormData;
    state.origFormData = OrigFormData;
    const Wrapped = function (this: unknown, form?: HTMLFormElement): FormData {
      if (form) writeBackAll();
      let instance: FormData;
      try {
        instance = form === undefined ? new OrigFormData() : new OrigFormData(form);
      } catch {
        instance = new OrigFormData();
      }
      if (form) reMaskAll();
      return instance;
    } as unknown as typeof OrigFormData;
    Wrapped.prototype = OrigFormData.prototype;
    g.FormData = Wrapped;
    state.formDataWrapped = true;
  }
}

export async function applyProtection(page: Page, fields: DetectedField[]): Promise<void> {
  await page.addStyleTag({ content: OVERLAY_CSS });
  await page.evaluate(installProtectionInPage, { fields, key: PROTECTION_STATE_KEY }, { isolatedContext: false });
}
