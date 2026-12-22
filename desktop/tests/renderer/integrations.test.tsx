// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GoogleIntegrationStatus } from "../../src/renderer/src/api/models";
import { IntegrationsScreen } from "../../src/renderer/src/screens/IntegrationsScreen";
import { useAppStore } from "../../src/renderer/src/store/app";

const { openExternal, api } = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string) => {}),
  api: {
    googleStatus: vi.fn(),
    googleAuthUrl: vi.fn(),
    googleDisconnect: vi.fn(),
    inventory: vi.fn(),
  },
}));

vi.mock("../../src/renderer/src/lib/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/src/lib/media")>();
  return { ...actual, openExternal };
});

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => api,
}));

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic";
const REDIRECT = "http://127.0.0.1:8788/integrations/google/callback";

function googleStatus(overrides: Partial<GoogleIntegrationStatus> = {}): GoogleIntegrationStatus {
  return {
    available: true,
    connected: false,
    email: "",
    scopes: [],
    redirectUri: REDIRECT,
    ...overrides,
  };
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};

beforeEach(() => {
  window.localStorage.clear();
  useAppStore.setState({ activeId: "desk", instances: [], toasts: [] });
  api.googleStatus.mockReset();
  api.googleAuthUrl.mockReset();
  api.googleDisconnect.mockReset();
  api.inventory.mockReset();
  api.googleStatus.mockResolvedValue(googleStatus());
  api.googleAuthUrl.mockResolvedValue(AUTH_URL);
  api.inventory.mockResolvedValue({ mcp: [], loading: false });
  openExternal.mockReset();
  openExternal.mockResolvedValue(undefined);
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows the unconfigured state with the redirect URI and no connect action, keeping Drive upcoming", async () => {
  api.googleStatus.mockResolvedValue(
    googleStatus({ available: false, redirectUri: REDIRECT }),
  );
  render(<IntegrationsScreen />);
  await waitFor(() => expect(api.googleStatus).toHaveBeenCalled());
  expect(await screen.findByText("Google integration not configured")).toBeTruthy();
  expect(screen.getByText(REDIRECT)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Connect Google account" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  expect(screen.getAllByText("Coming soon")).toHaveLength(1);
  expect(screen.getByText("Google Drive").closest("li")?.textContent).toContain("Coming soon");
  expect(screen.getByText("Google Calendar")).toBeTruthy();
  expect(screen.getByText("Gmail")).toBeTruthy();
});

it("opens the authorization URL and polls through a transient error until the account is connected", async () => {
  vi.useFakeTimers();
  const connected = googleStatus({
    connected: true,
    email: "person@example.com",
    scopes: ["openid", "email"],
  });
  api.googleStatus
    .mockResolvedValueOnce(googleStatus())
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(connected);

  render(<IntegrationsScreen />);
  await flush();
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Connect Google account" }));
  await flush();
  await flush();
  expect(openExternal).toHaveBeenCalledWith(AUTH_URL);
  expect(screen.getByText("Waiting for authorization in your browser…")).toBeTruthy();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  await flush();
  expect(screen.getByText("Waiting for authorization in your browser…")).toBeTruthy();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  await flush();
  expect(screen.getByText("person@example.com")).toBeTruthy();
  expect(screen.getAllByText("Available")).toHaveLength(2);
  expect(screen.getAllByText("Coming soon")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
});

it("asks for confirmation, disconnects the connected account and shows a toast", async () => {
  api.googleStatus.mockResolvedValue(
    googleStatus({ connected: true, email: "person@example.com", scopes: ["openid"] }),
  );
  api.googleDisconnect.mockResolvedValue(googleStatus());
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);

  render(<IntegrationsScreen />);
  await waitFor(() => expect(screen.getByText("person@example.com")).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  expect(api.googleDisconnect).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Disconnect the Google account"));

  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(api.googleDisconnect).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole("button", { name: "Connect Google account" })).toBeTruthy();
  expect(screen.queryByText("person@example.com")).toBeNull();
  expect(useAppStore.getState().toasts.some((toast) => toast.message === "Google account disconnected")).toBe(true);
  expect(useAppStore.getState().toasts.at(-1)?.kind).toBe("success");
});

it("shows a load error with retry and keeps the MCP tab working", async () => {
  api.googleStatus
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(googleStatus());
  render(<IntegrationsScreen />);
  expect(await screen.findByText("Could not load Google integration status.")).toBeTruthy();
  expect(screen.getByText("Google Calendar")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(
    await screen.findByRole("button", { name: "Connect Google account" }),
  ).toBeTruthy();
  expect(api.inventory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open MCP" }));
  expect(screen.getByRole("button", { name: "MCP" }).getAttribute("aria-pressed")).toBe("true");
  await waitFor(() => expect(api.inventory).toHaveBeenCalled());
});
