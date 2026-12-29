// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CaptureEditor } from "../../src/renderer/src/capture/CaptureEditor";
import { exportCapture } from "../../src/renderer/src/capture/rasterize";

vi.mock("../../src/renderer/src/capture/rasterize", () => ({ exportCapture: vi.fn(async () => ({ bytes: new Uint8Array([1]), mime: "image/png" })) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("asks only what to do with what was framed, keeps drawing behind its button and sends with Enter", async () => {
  vi.stubGlobal("Image", class {
    src = "";
    naturalWidth = 800;
    naturalHeight = 600;
    decode = async () => undefined;
  });
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:example", revokeObjectURL: () => undefined }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal("ResizeObserver", class {
    observe = () => undefined;
    disconnect = () => undefined;
  });
  const sent = vi.fn();
  const session = { id: "s-1", name: "Work", default: true, createdAt: "2026-01-01T00:00:00.000Z", lastAt: "2026-01-01T00:00:00.000Z" };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") sent(url);
    return new Response(JSON.stringify({ sessions: [session] }), { status: init?.method === "POST" ? 202 : 200, headers: { "content-type": "application/json" } });
  }));
  const close = vi.fn(async () => undefined);
  vi.stubGlobal("kou", {
    instances: { list: async () => ({ instances: [{ id: "desk", name: "Kou", baseUrl: "http://127.0.0.1:9" }], activeId: "desk" }), token: async () => "token" },
    capture: {
      current: async () => ({ bytes: new Uint8Array([1]), mime: "image/png", width: 800, height: 600 }),
      defaultTarget: async () => null, rememberTarget: async () => undefined, openSession: async () => undefined, close,
    },
  });
  render(<CaptureEditor />);
  fireEvent.click(await screen.findByRole("button", { name: "Full screen" }));

  const message = screen.getByLabelText("Message");
  expect(document.activeElement).toBe(message);
  expect(screen.queryByRole("toolbar")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Draw" }));
  expect(screen.getByRole("button", { name: "Arrow" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Eraser" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "More tools" }));
  expect(screen.getByRole("button", { name: "Eraser" })).toBeTruthy();

  await screen.findByRole("option", { name: "Work" });
  fireEvent.change(message, { target: { value: "read this" } });
  fireEvent.keyDown(message, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(message, { key: "Escape" });
  expect(exportCapture).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(message, { key: "Enter" });
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(sent).toHaveBeenCalledTimes(1);
});
