// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewCard } from "../../src/renderer/src/components/chat/ViewCard";
import type { ViewItem } from "../../src/renderer/src/store/chat";

const sendPrompt = vi.fn<(instanceId: string, sessionId: string, text: string) => Promise<void>>();

vi.mock("../../src/renderer/src/session/manager", () => ({
  sendPrompt: (instanceId: string, sessionId: string, text: string) =>
    sendPrompt(instanceId, sessionId, text),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  document.documentElement.removeAttribute("data-theme");
  Reflect.deleteProperty(window, "kou");
});

function item(code: string, format = "html"): ViewItem {
  return {
    kind: "view",
    key: "e-1",
    id: 1,
    at: 1,
    view: { id: "v-1", title: "Agenda", code, format },
  };
}

function installBridge() {
  const register = vi.fn(async (_id: string, _html: string) => undefined);
  const release = vi.fn(async (_id: string) => undefined);
  const openExternal = vi.fn(async (_url: string) => undefined);
  Object.defineProperty(window, "kou", {
    configurable: true,
    value: { widget: { register, release }, app: { openExternal } },
  });
  return { register, release, openExternal };
}

async function mount(code: string, format = "html") {
  const bridge = installBridge();
  const { container } = render(
    <ViewCard item={item(code, format)} activeId="instance-1" sessionId="session-1" />,
  );
  const iframe = await waitFor(() => {
    const node = container.querySelector("iframe");
    if (!node) throw new Error("view iframe not rendered");
    return node as HTMLIFrameElement;
  });
  const post = vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(() => undefined);
  return { container, iframe, bridge, post };
}

function emit(iframe: HTMLIFrameElement, data: unknown, source: MessageEventSource | null = iframe.contentWindow) {
  const event = new MessageEvent("message", { data });
  Object.defineProperty(event, "source", { value: source });
  act(() => {
    window.dispatchEvent(event);
  });
}

describe("ViewCard", () => {
  it("registers the document and renders it in an allow-scripts sandbox with its own origin", async () => {
    const { iframe, bridge } = await mount('<script>window.ok = true;</script><div>Today</div>');
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("src")).toMatch(/^kou-widget:\/\/w-[a-z0-9-]+\/index\.html$/);
    expect(iframe.getAttribute("srcdoc")).toBeNull();
    expect(bridge.register).toHaveBeenCalledTimes(1);
    const [id, html] = bridge.register.mock.calls[0]!;
    expect(iframe.getAttribute("src")).toContain(id);
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("window.ok = true");
    expect(html).toContain("__kouWidgetBridge");
  });

  it("releases the registered document on unmount", async () => {
    const { iframe, bridge } = await mount("<div>Today</div>");
    const id = new URL(iframe.src).hostname;
    cleanup();
    expect(bridge.release).toHaveBeenCalledWith(id);
  });

  it("labels an untitled card as Widget", async () => {
    installBridge();
    const base = item("<div>Today</div>");
    const { container } = render(
      <ViewCard
        item={{ ...base, view: { ...base.view, title: "" } }}
        activeId="instance-1"
        sessionId="session-1"
      />,
    );
    await waitFor(() => expect(container.querySelector(".view-card-head")?.textContent).toBe("Widget"));
  });

  it("resizes from validated messages only, ignoring foreign or malformed ones", async () => {
    const { iframe } = await mount("<div>Today</div>");
    emit(iframe, { source: "kou-widget", type: "resize", height: 320 });
    expect(iframe.style.height).toBe("320px");
    emit(iframe, { source: "kou-widget", type: "resize", height: 99999 });
    expect(iframe.style.height).toBe("2400px");
    emit(iframe, { source: "kou-widget", type: "resize", height: 500 }, window);
    emit(iframe, { source: "other", type: "resize", height: 100 });
    emit(iframe, { source: "kou-widget", type: "resize", height: -10 });
    expect(iframe.style.height).toBe("2400px");
  });

  it("sends prompts through the active chat, locks controls and re-enables on failure", async () => {
    sendPrompt.mockRejectedValueOnce(new Error("offline"));
    const { iframe, post } = await mount('<button type="button" data-prompt="Open">Open</button>');
    emit(iframe, { source: "kou-widget", type: "prompt", prompt: "Open tasks" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Could not send. Try again."));
    expect(sendPrompt).toHaveBeenCalledWith("instance-1", "session-1", "Open tasks");
    expect(post).toHaveBeenLastCalledWith({ source: "kou-parent", type: "disabled", disabled: false }, "*");

    sendPrompt.mockResolvedValueOnce(undefined);
    emit(iframe, { source: "kou-widget", type: "prompt", prompt: "  Try again  " });
    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(2));
    expect(sendPrompt).toHaveBeenLastCalledWith("instance-1", "session-1", "Try again");
    expect(post).toHaveBeenLastCalledWith({ source: "kou-parent", type: "disabled", disabled: true }, "*");
  });

  it("opens http(s) links through the desktop bridge and ignores unsafe URLs", async () => {
    const { iframe, bridge } = await mount('<a href="https://example.com/docs">Docs</a>');
    emit(iframe, { source: "kou-widget", type: "open-url", url: "https://example.com/docs" });
    expect(bridge.openExternal).toHaveBeenCalledWith("https://example.com/docs");
    emit(iframe, { source: "kou-widget", type: "open-url", url: "javascript:alert(1)" });
    expect(bridge.openExternal).toHaveBeenCalledTimes(1);
  });

  it("sends theme and lock state on load/ready and follows theme changes", async () => {
    document.documentElement.dataset.theme = "light";
    const { iframe, post } = await mount("<div>Today</div>");
    const src = iframe.getAttribute("src");
    fireEvent.load(iframe);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ source: "kou-parent", type: "theme", theme: "light" }),
      "*",
    );
    expect(post).toHaveBeenCalledWith(
      { source: "kou-parent", type: "disabled", disabled: false },
      "*",
    );
    post.mockClear();
    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({ source: "kou-parent", type: "theme", theme: "dark" }),
        "*",
      ),
    );
    expect(iframe.getAttribute("src")).toBe(src);
    expect(post.mock.calls.some(([message]) => (message as { css?: string }).css?.includes("color-scheme: dark"))).toBe(true);
  });
});
