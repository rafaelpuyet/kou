//! Page snapshot script used by the browser filler: reads raw field facts, never values.
pub const SNAPSHOT_FIELDS_JS: &str = r##"(() => {
  const collectRawFields = () => {
    const doc = document;
    if (!doc) return [];
    const all = Array.from(doc.querySelectorAll("input, select"));
    const forms = [];
    const cssEscape = (value) => {
      const css = globalThis.CSS;
      if (css && typeof css.escape === "function") return css.escape(value);
      const escaped = value.replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
      return escaped.replace(/^(\d)/, "\\3$1 ");
    };
    const cssAttr = (value) => value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
    const formIndex = (el) => {
      let node = el.parentElement;
      while (node) {
        if (node.tagName === "FORM") {
          let index = forms.indexOf(node);
          if (index < 0) { index = forms.length; forms.push(node); }
          return index;
        }
        node = node.parentElement;
      }
      return -1;
    };
    const buildSelector = (el) => {
      const id = el.getAttribute("id");
      if (id) {
        const dup = all.filter((candidate) => candidate.getAttribute("id") === id).length;
        if (dup === 1) return "#" + cssEscape(id);
      }
      const name = el.getAttribute("name");
      if (name) {
        const dup = all.filter((candidate) => candidate.getAttribute("name") === name).length;
        if (dup === 1) return el.tagName.toLowerCase() + "[name=\"" + cssAttr(name) + "\"]";
      }
      const parts = [];
      let node = el;
      while (node && node.nodeType === 1 && node.tagName !== "HTML") {
        const tag = node.tagName.toLowerCase();
        const parent = node.parentElement;
        if (!parent) { parts.unshift(tag); break; }
        const siblings = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
        parts.unshift(siblings.length > 1 ? tag + ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")" : tag);
        node = parent;
      }
      return parts.join(" > ");
    };
    const inspectField = (el) => {
      const box = el.getBoundingClientRect();
      let opacity = 1;
      for (let node = el; node !== null; node = node.parentElement) {
        const value = Number(getComputedStyle(node).opacity);
        opacity *= Number.isFinite(value) ? value : 1;
      }
      const visible = typeof el.checkVisibility === "function"
        ? el.checkVisibility({ visibilityProperty: true })
        : getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none";
      const shown = visible && opacity > 0.1 && box.width > 4 && box.height > 4 &&
        box.right + scrollX > 0 && box.bottom + scrollY > 0 &&
        box.left + scrollX < document.documentElement.scrollWidth;
      const form = el.form ?? null;
      const targets = form === null ? [] : [
        Element.prototype.getAttribute.call(form, "action"),
        ...Array.from(doc.querySelectorAll("[formaction]"))
          .filter((button) => button.form === form)
          .map((button) => button.getAttribute("formaction")),
      ];
      const sends = targets.flatMap((target) => {
        if (target === null || target.trim() === "" || /^\s*javascript:/i.test(target)) return [];
        try { return [new URL(target, document.baseURI).href]; } catch { return []; }
      });
      return { shown, sends };
    };
    return all.map((el) => {
      const tag = el.tagName.toLowerCase();
      let options = [];
      if (tag === "select" && el.options) {
        options = Array.from(el.options).map((option) => ({
          value: option.value ?? "",
          label: (option.textContent ?? "").trim(),
        }));
      }
      const inspected = inspectField(el);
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
        maxLength: typeof el.maxLength === "number" ? el.maxLength : -1,
        form: formIndex(el),
        shown: inspected.shown,
        sends: inspected.sends,
      };
    });
  };
  return collectRawFields();
})()"##;
