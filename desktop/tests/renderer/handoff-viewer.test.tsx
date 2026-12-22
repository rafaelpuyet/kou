// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { markHandoffDone } = vi.hoisted(() => ({ markHandoffDone: vi.fn() }));

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({
    issueTicket: async () => "ticket",
    browserLiveUrl: (id: string, ticket: string) => `ws://127.0.0.1:8788/browser/live?ticket=${ticket}&id=${id}`,
  }),
  markHandoffDone,
}));

import { HandoffViewer } from "../../src/renderer/src/components/HandoffViewer";
import { I18nProvider } from "../../src/renderer/src/i18n";
import { useHandoffStore } from "../../src/renderer/src/store/handoff";

class FakeSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  sent: Array<Record<string, unknown>> = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED;
  }

  receive(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

beforeEach(() => {
  FakeSocket.instances = [];
  markHandoffDone.mockClear();
  vi.stubGlobal("WebSocket", FakeSocket);
  useHandoffStore.getState().open({
    instanceId: "local",
    sessionId: "kou",
    handoffId: "h1",
    message: "Inicia sesión aquí",
    expiresAt: Date.now() + 5 * 60_000,
  });
});

afterEach(() => {
  cleanup();
  useHandoffStore.getState().close();
  vi.unstubAllGlobals();
});

describe("handoff viewer", () => {
  it("enters the live page, sends input and returns control on confirm", async () => {
    render(
      <I18nProvider locale="es">
        <HandoffViewer />
      </I18nProvider>,
    );

    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toContain("/browser/live?");
    expect(socket.url).toContain("id=h1");

    act(() => {
      socket.receive({ type: "ready", width: 1280, height: 720, message: "Inicia sesión aquí" });
    });
    expect(screen.getByText("Tienes el control. Kou está en pausa.")).toBeTruthy();

    const stage = screen.getByRole("application");
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerUp(stage, { pointerId: 1, button: 0, clientX: 10, clientY: 20 });
    fireEvent.keyDown(stage, { key: "a", code: "KeyA", keyCode: 65 });
    fireEvent.keyDown(stage, {
      key: "@",
      code: "KeyQ",
      keyCode: 81,
      ctrlKey: true,
      altKey: true,
    });
    fireEvent.keyDown(stage, { key: "v", code: "KeyV", keyCode: 86, ctrlKey: true });
    fireEvent.paste(stage, { clipboardData: { getData: () => "user@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirmar y continuar/ }));

    expect(socket.sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "mouse", action: "down", button: "left" }),
        expect.objectContaining({ type: "mouse", action: "up", button: "left" }),
        expect.objectContaining({ type: "key", action: "down", key: "a", text: "a" }),
        expect.objectContaining({ type: "key", action: "down", key: "@", text: "@" }),
        { type: "text", text: "user@example.com" },
        { type: "confirm" },
      ]),
    );
    expect(socket.sent.some((message) => message.type === "key" && message.key === "v")).toBe(false);

    act(() => {
      socket.receive({ type: "done", status: "confirmed" });
    });
    expect(markHandoffDone).toHaveBeenCalledWith("local", "kou", "h1", "confirmed");
    expect(screen.getByText("Listo. Kou vuelve a tener el control.")).toBeTruthy();
  });
});
