import { describe, expect, it } from "vitest";
import { buildViewDocument, parseWidgetMessage, VIEW_CSP } from "../../src/renderer/src/lib/view";

describe("sandboxed widget document", () => {
  it("builds a document with JavaScript, external resources, theme tokens and its own CSP", () => {
    const code =
      '<script src="https://cdn.example.test/chart.js"></script><link rel="stylesheet" href="https://fonts.example.test/a.css"><style>.grid{display:grid}</style><script>window.ready = true;</script><button type="button" data-prompt="Run">Run</button>';
    const doc = buildViewDocument({ code, format: "html", theme: "dark" });
    expect(doc).toContain(`http-equiv="Content-Security-Policy" content="${VIEW_CSP}"`);
    expect(doc).toContain('<html data-theme="dark">');
    expect(doc).toContain('<style id="kou-view-theme">');
    expect(doc).toContain("color-scheme: dark");
    expect(doc).toContain("--kou-text: #f6f6f6");
    expect(doc).toContain(code);
    expect(doc).toContain("__kouWidgetBridge");
    expect(VIEW_CSP).toContain("script-src 'unsafe-inline' https:");
    expect(VIEW_CSP).toContain("style-src 'unsafe-inline' https:");
    expect(VIEW_CSP).toContain("img-src https: data: blob:");
    expect(VIEW_CSP).toContain("font-src https: data:");
    expect(VIEW_CSP).toContain("connect-src 'none'");
    expect(VIEW_CSP).toContain("form-action 'none'");
    expect(VIEW_CSP).toContain("object-src 'none'");
    expect(VIEW_CSP).not.toContain("file:");
  });

  it("keeps declarative forms and wraps standalone SVG in the centering container", () => {
    const doc = buildViewDocument({
      code: '<form data-prompt="Send {name}"><input name="name" type="text"><button type="submit">Send</button></form>',
      format: "html",
      theme: "light",
    });
    expect(doc).toContain('data-prompt="Send {name}"');
    expect(doc).toContain('type="submit"');
    const svg = buildViewDocument({
      code: '<svg viewBox="0 0 100 50"><rect width="100" height="50"/></svg>',
      format: "svg",
      theme: "light",
    });
    expect(svg).toContain('<div class="view-svg"><svg');
    expect(svg).toContain("justify-content: center");
  });
});

describe("widget parent messages", () => {
  it("accepts valid ready, resize, prompt, open-url and error messages", () => {
    const base = { source: "kou-widget" };
    expect(parseWidgetMessage({ ...base, type: "ready" })).toEqual({ type: "ready" });
    expect(parseWidgetMessage({ ...base, type: "resize", height: 320 })).toEqual({
      type: "resize",
      height: 320,
    });
    expect(parseWidgetMessage({ ...base, type: "prompt", prompt: "  Open  " })).toEqual({
      type: "prompt",
      prompt: "Open",
    });
    expect(parseWidgetMessage({ ...base, type: "open-url", url: "https://example.com" })).toEqual({
      type: "open-url",
      url: "https://example.com",
    });
    expect(parseWidgetMessage({ ...base, type: "error" })).toEqual({ type: "error" });
  });

  it("rejects foreign sources, invalid sizes, empty prompts and unsafe URLs", () => {
    expect(parseWidgetMessage(null)).toBeNull();
    expect(parseWidgetMessage({ source: "other", type: "ready" })).toBeNull();
    expect(parseWidgetMessage({ source: "kou-widget", type: "resize", height: -1 })).toBeNull();
    expect(parseWidgetMessage({ source: "kou-widget", type: "resize", height: Number.NaN })).toBeNull();
    expect(parseWidgetMessage({ source: "kou-widget", type: "prompt", prompt: "   " })).toBeNull();
    expect(
      parseWidgetMessage({ source: "kou-widget", type: "prompt", prompt: "x".repeat(4001) }),
    ).toBeNull();
    expect(
      parseWidgetMessage({ source: "kou-widget", type: "open-url", url: "file:///C:/secret.txt" }),
    ).toBeNull();
    expect(parseWidgetMessage({ source: "kou-widget", type: "unknown" })).toBeNull();
  });
});
