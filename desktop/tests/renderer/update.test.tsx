// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateBanner } from "../../src/renderer/src/components/UpdateBanner";
import { UpdateStorm } from "../../src/renderer/src/components/UpdateStorm";
import { I18nProvider } from "../../src/renderer/src/i18n";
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
  it("shows the update in the sidebar and runs the storm while applying", async () => {
    render(
      <I18nProvider locale="en">
        <UpdateBanner />
      </I18nProvider>,
    );
    await act(async () => {
      await useUpdateStore.getState().load();
    });
    const button = screen.getByRole("button", { name: "Update to 2.0.0" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(useUpdateStore.getState().storm).toBe(true);
    await act(async () => {
      await applyPromise;
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(useUpdateStore.getState().storm).toBe(false);
    expect(useUpdateStore.getState().status?.current).toBe("2.0.0");
  });

  it("renders the storm overlay with the version", () => {
    render(
      <I18nProvider locale="en">
        <UpdateStorm version="2.0.0" />
      </I18nProvider>,
    );
    expect(screen.getByText("Updating…")).toBeTruthy();
    expect(screen.getByText("Version 2.0.0")).toBeTruthy();
  });
});
