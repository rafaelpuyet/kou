import { MAX_VIEW_PROMPT_CHARS, VIEW_MAX_HEIGHT } from "./theme";

/**
 * Script injected into the sandboxed widget document. It owns the only bridge to the parent
 * card: size reports, validated prompt requests, external link opens and theme updates.
 */
export function viewBridgeScript(): string {
  return `(function(){
  if (window.__kouWidgetBridge) return;
  window.__kouWidgetBridge = true;
  var MAX_PROMPT = ${MAX_VIEW_PROMPT_CHARS};
  var MAX_HEIGHT = ${VIEW_MAX_HEIGHT};
  var SOURCE = "kou-widget";
  var PARENT_SOURCE = "kou-parent";
  var parentWindow = window.parent;
  var busy = false;
  var locked = [];
  function post(message) {
    try { message.source = SOURCE; parentWindow.postMessage(message, "*"); } catch (_) {}
  }
  function lockControls() {
    if (locked.length > 0) return;
    var nodes = document.querySelectorAll("button[data-prompt], button[type='submit'], form[data-prompt] input, form[data-prompt] select, form[data-prompt] textarea");
    for (var i = 0; i < nodes.length; i++) {
      if (!nodes[i].disabled) {
        nodes[i].disabled = true;
        nodes[i].setAttribute("aria-disabled", "true");
        locked.push(nodes[i]);
      }
    }
  }
  function unlockControls() {
    for (var i = 0; i < locked.length; i++) {
      locked[i].disabled = false;
      locked[i].removeAttribute("aria-disabled");
    }
    locked = [];
  }
  function fail() { busy = false; unlockControls(); }
  function addValue(values, order, name, value) {
    if (!(name in values)) { values[name] = []; order.push(name); }
    if (value !== "") values[name].push(value);
  }
  function buildFormPrompt(form) {
    var template = (form.getAttribute("data-prompt") || "").trim();
    if (!template || template.length > MAX_PROMPT) return null;
    var values = {};
    var order = [];
    var controls = form.querySelectorAll("input, select, textarea");
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i];
      var tag = control.tagName.toLowerCase();
      var name = (control.getAttribute("name") || control.id || "").trim();
      if (!name) continue;
      if (control.disabled) { addValue(values, order, name, ""); continue; }
      if (tag === "input") {
        var type = (control.getAttribute("type") || "text").toLowerCase();
        if (type === "checkbox" || type === "radio") {
          addValue(values, order, name, control.checked ? control.value : "");
        } else if (type !== "submit" && type !== "reset" && type !== "button" && type !== "image") {
          addValue(values, order, name, control.value.trim());
        }
      } else if (tag === "select") {
        var selected = [];
        for (var k = 0; k < control.options.length; k++) {
          var option = control.options[k];
          if (!option.selected) continue;
          var value = (option.value || option.text || "").trim();
          if (value !== "") selected.push(value);
        }
        addValue(values, order, name, selected.join(", "));
      } else {
        addValue(values, order, name, control.value.trim());
      }
    }
    var used = {};
    var prompt = template.replace(/\\{([A-Za-z0-9_-]+)\\}/g, function (whole, name) {
      if (!(name in values)) return whole;
      used[name] = true;
      return values[name].join(", ");
    });
    var extra = [];
    for (var n = 0; n < order.length; n++) {
      var key = order[n];
      if (used[key]) continue;
      var joined = values[key].join(", ").trim();
      if (joined !== "") extra.push(key + ": " + joined);
    }
    if (extra.length > 0) prompt = prompt + "\\n" + extra.join("\\n");
    prompt = prompt.trim();
    if (!prompt || prompt.length > MAX_PROMPT) return null;
    return prompt;
  }
  function send(prompt) {
    if (busy) return;
    var text = (prompt || "").trim();
    if (!text || text.length > MAX_PROMPT) return;
    busy = true;
    lockControls();
    post({ type: "prompt", prompt: text });
  }
  function submitForm(form) {
    if (busy) return;
    var prompt = buildFormPrompt(form);
    if (prompt === null) { post({ type: "error" }); return; }
    send(prompt);
  }
  function onClick(event) {
    var target = event.target;
    if (!target || typeof target.closest !== "function") return;
    var link = target.closest("a");
    if (link) {
      var href = (link.getAttribute("href") || "").trim();
      if (href.charAt(0) === "#") return;
      event.preventDefault();
      if (!event.isTrusted) return;
      if (/^https?:\\/\\//i.test(href)) post({ type: "open-url", url: href });
      return;
    }
    if (!event.isTrusted) return;
    var button = target.closest("button");
    if (!button) return;
    var type = (button.getAttribute("type") || "").trim().toLowerCase();
    var form = button.closest("form[data-prompt]");
    if (form && type === "submit" && (button.getAttribute("data-prompt") || "").trim() === "") {
      event.preventDefault();
      if (busy || button.disabled) return;
      submitForm(form);
      return;
    }
    var promptButton = target.closest("button[data-prompt]");
    if (!promptButton) return;
    event.preventDefault();
    if (busy || promptButton.disabled) return;
    var prompt = (promptButton.getAttribute("data-prompt") || "").trim();
    if (!prompt || prompt.length > MAX_PROMPT) return;
    send(prompt);
  }
  function onSubmit(event) {
    var target = event.target;
    if (!target || typeof target.closest !== "function") return;
    var form = target.closest("form[data-prompt]");
    if (!form) return;
    event.preventDefault();
    if (!event.isTrusted || busy) return;
    submitForm(form);
  }
  function measure() {
    var body = document.body;
    var root = document.documentElement;
    var bodyHeight = Math.max(body ? body.scrollHeight : 0, body ? body.offsetHeight : 0);
    var raw = bodyHeight > 0 ? bodyHeight : Math.max(root ? root.scrollHeight : 0, root ? root.offsetHeight : 0);
    var height = Math.min(Math.max(Math.ceil(raw || 0), 24), MAX_HEIGHT);
    post({ type: "resize", height: height });
  }
  window.addEventListener("click", onClick, true);
  window.addEventListener("submit", onSubmit, true);
  window.addEventListener("message", function (event) {
    if (event.source !== parentWindow) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.source !== PARENT_SOURCE) return;
    if (data.type === "theme") {
      if (data.theme === "light" || data.theme === "dark") {
        document.documentElement.dataset.theme = data.theme;
        var style = document.getElementById("kou-view-theme");
        if (style && typeof data.css === "string" && data.css.length <= 8000) style.textContent = data.css;
      }
    } else if (data.type === "disabled") {
      var disabled = data.disabled === true;
      busy = disabled;
      if (disabled) lockControls();
      else unlockControls();
    }
  });
  function start() {
    measure();
    if (typeof ResizeObserver !== "undefined") {
      var observer = new ResizeObserver(function () { measure(); });
      if (document.documentElement) observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    }
    window.addEventListener("resize", measure);
    window.addEventListener("load", measure);
    document.addEventListener("load", measure, true);
    post({ type: "ready" });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();`;
}
