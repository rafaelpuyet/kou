// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateBanner } from "../../src/renderer/src/components/UpdateBanner";
import { I18nProvider } from "../../src/renderer/src/i18n";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useUpdateStore } from "../../src/renderer/src/store/update";
import type { UpdateStatus } from "../../src/shared/update";

const available: UpdateStatus = {
  current: "1.0.0",
  latest: "2.0.0",
  available: true,
  canUpdate: true,
  state: "ready",
};

let applyPromise: Promise<UpdateStatus> | null = null;
const apply = vi.fn(() => {
  applyPromise = new Promise<UpdateStatus>((resolve) => {
    setTimeout(
      () => resolve({ ...available, current: "2.0.0", available: false, state: "idle" }),
      20,
    );
  });
  return applyPromise;
});
const status = vi.fn(async () => available);
const check = vi.fn(async () => available);

beforeEach(() => {
  vi.clearAllMocks();
  applyPromise = null;
  useUpdateStore.setState({ status: null, storm: false });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
  Object.defineProperty(window, "kou", {
    configurable: true,
    writable: true,
    value: {
      update: { status, check, apply },
      onEvent: () => () => undefined,
    },
  });
});

afterEach(() => {
  cleanup();
});

describe("desktop update notice", () => {
  it("offers the update once it is downloaded and strikes the button that starts it", async () => {
    render(
      <I18nProvider locale="en">
        <UpdateBanner />
      </I18nProvider>,
    );
    await act(async () => {
      await useUpdateStore.getState().load();
    });
    act(() => useUpdateStore.setState({ status: { ...available, state: "downloading" } }));
    expect(screen.queryByRole("button")).toBeNull();
    act(() => useUpdateStore.setState({ status: available }));
    const button = screen.getByRole("button", { name: "Update to 2.0.0" });
    button.querySelector("svg")!.getBoundingClientRect = () => ({ left: 20, top: 600, width: 20, height: 20 }) as DOMRect;
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(useUpdateStore.getState()).toMatchObject({ storm: true, origin: { x: 30, y: 610 } });
    await act(async () => {
      await applyPromise;
    });
    expect(useUpdateStore.getState().storm).toBe(true);
  });

  it("returns to the same view and session after the window reloads", async () => {
    window.sessionStorage.setItem(
      "kou.resume",
      JSON.stringify({ view: "tasks", settingsSection: null, sessions: { home: "s2" } }),
    );
    vi.resetModules();
    const { useAppStore: app } = await import("../../src/renderer/src/store/app");
    const { useSessionsStore: sessions } = await import("../../src/renderer/src/store/sessions");
    const instance = { id: "home", name: "Home", baseUrl: "http://192.0.2.1", mode: "remote" };
    Object.assign(window.kou, {
      prefs: { get: async () => ({}) },
      app: { info: async () => ({}) },
      instances: { list: async () => ({ instances: [instance], activeId: "home" }) },
    });
    await app.getState().init();
    expect(app.getState()).toMatchObject({ screen: "app", view: "tasks" });
    const session = { name: "", createdAt: "", lastAt: "" };
    sessions.getState().setSessions("home", [
      { ...session, id: "s1", default: true },
      { ...session, id: "s2", default: false },
    ]);
    expect(sessions.getState().byInstance.home?.activeId).toBe("s2");
    expect(window.sessionStorage.getItem("kou.resume")).toBeNull();
  });

  it("ends the storm and says so when the update fails", async () => {
    apply.mockImplementationOnce(() => Promise.reject(new Error("The updated server did not start.")));
    useUpdateStore.setState({ status: available });
    await act(() => useUpdateStore.getState().apply(document.body));
    expect(useUpdateStore.getState()).toMatchObject({ storm: false, status: { state: "failed" } });
    expect(useAppStore.getState().toasts.at(-1)?.message).toBe("Update failed");
  });
});
