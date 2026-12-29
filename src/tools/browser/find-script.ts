export interface FoundElement {
  tag: string;
  role: string;
  label: string;
  value?: string;
  selector: string;
  hidden?: boolean;
  protected?: boolean;
  disabled?: boolean;
  checked?: boolean;
}

export interface FindPayload {
  items: FoundElement[];
  total: number;
}

/** Runs inside the page: what a person could touch, with a stable selector. */
export const FIND_SCRIPT = (input: { what: string; limit: number; labelChars: number; covered: string[] }): FindPayload => {
  /** Filled by the vault: neither the value nor a label made of it leaves the page. */
  const covered = new Set(input.covered.flatMap((selector) => Array.from(document.querySelectorAll(selector))));
  const visible = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return (
      box.width > 1 &&
      box.height > 1 &&
      style.visibility !== "hidden" &&
      style.display !== "none" &&
      style.opacity !== "0"
    );
  };
  const selectorFor = (el: Element): string => {
    if (!(el.getRootNode() instanceof ShadowRoot)) {
      if (el.id !== "") return "#" + CSS.escape(el.id);
      const name = el.getAttribute("name");
      if (name !== null && name !== "")
        return el.tagName.toLowerCase() + "[name=" + JSON.stringify(name) + "]";
      const testId = el.getAttribute("data-testid");
      if (testId !== null && testId !== "") return "[data-testid=" + JSON.stringify(testId) + "]";
      const aria = el.getAttribute("aria-label");
      if (aria !== null && aria.trim() !== "")
        return "[aria-label=" + JSON.stringify(aria.trim()) + "]";
    }
    const parts: string[] = [];
    let node: Element | null = el;
    while (node !== null && node !== document.body && node !== document.documentElement) {
      const parent: Element | null = node.parentElement;
      if (parent !== null) {
        parts.unshift(
          node.tagName.toLowerCase() +
            ":nth-child(" +
            (Array.from(parent.children).indexOf(node) + 1) +
            ")",
        );
        node = parent;
        continue;
      }
      const root = node.getRootNode();
      if (root instanceof ShadowRoot) {
        const current = node;
        const host = root.host;
        const siblings = Array.from(root.children).filter((child) => child.tagName === current.tagName);
        const position = siblings.indexOf(current) + 1;
        parts.unshift(current.tagName.toLowerCase() + ":nth-of-type(" + Math.max(position, 1) + ")");
        return selectorFor(host) + " " + parts.join(" > ");
      }
      break;
    }
    return parts.join(" > ");
  };
  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role");
    if (explicit !== null && explicit.trim() !== "") return explicit.trim();
    const tag = el.tagName.toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el as HTMLInputElement).type;
      if (type === "checkbox" || type === "radio") return type;
      if (type === "file") return "file";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    if ((el as HTMLElement).isContentEditable) return "textbox";
    return tag;
  };
  const labelOf = (el: Element): string => {
    const aria = el.getAttribute("aria-label");
    if (aria !== null && aria.trim() !== "") return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy !== null) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim();
      if (text !== "") return text;
    }
    if (el.id !== "") {
      const forLabel = document.querySelector("label[for=" + JSON.stringify(el.id) + "]");
      if (forLabel !== null && (forLabel.textContent ?? "").trim() !== "")
        return (forLabel.textContent ?? "").trim();
    }
    const closest = el.closest("label");
    if (closest !== null && (closest.textContent ?? "").trim() !== "")
      return (closest.textContent ?? "").trim();
    const own = ((el as HTMLElement).innerText ?? "").trim();
    if (own !== "") return own;
    const placeholder = el.getAttribute("placeholder");
    if (placeholder !== null && placeholder.trim() !== "") return placeholder.trim();
    const alt = el.getAttribute("alt");
    if (alt !== null && alt.trim() !== "") return alt.trim();
    const title = el.getAttribute("title");
    if (title !== null && title.trim() !== "") return title.trim();
    if (el instanceof HTMLInputElement && el.type === "file") {
      return el.getAttribute("name") || el.id || "file";
    }
    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      return covered.has(el) ? "" : el.value.trim();
    }
    return "";
  };
  const valueFor = (el: Element): string | undefined => {
    if (covered.has(el)) return "••••";
    if (el instanceof HTMLInputElement)
      return el.type === "checkbox" || el.type === "radio" ? undefined : el.value;
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return el.value;
    return undefined;
  };
  const what = input.what.trim().toLowerCase();
  const items: FoundElement[] = [];
  let total = 0;
  const seen = new Set<Element>();
  const walk = (root: Document | ShadowRoot): void => {
    const candidates = root.querySelectorAll(
      "a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem]," +
        "[role=checkbox],[role=radio],[contenteditable='true'],[onclick],[tabindex]:not([tabindex='-1'])",
    );
    for (const el of Array.from(candidates)) {
      const isFile = el instanceof HTMLInputElement && el.type === "file";
      const shown = visible(el);
      if (seen.has(el) || (!shown && !isFile)) continue;
      seen.add(el);
      const label = labelOf(el).replace(/\s+/g, " ").slice(0, input.labelChars);
      const role = roleOf(el);
      const value = valueFor(el);
      if (
        what !== "" &&
        ![label, role, el.tagName.toLowerCase(), value ?? ""].join(" ").toLowerCase().includes(what)
      ) {
        continue;
      }
      total += 1;
      if (items.length >= input.limit) continue;
      items.push({
        tag: el.tagName.toLowerCase(),
        role,
        label,
        selector: selectorFor(el),
        ...(covered.has(el) ? { protected: true } : {}),
        ...(shown ? {} : { hidden: true }),
        ...(value !== undefined ? { value } : {}),
        ...(el.hasAttribute("disabled") ? { disabled: true } : {}),
        ...(el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")
          ? { checked: el.checked }
          : {}),
      });
    }
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.shadowRoot !== null) walk(el.shadowRoot);
    }
  };
  walk(document);
  return { items, total };
};
