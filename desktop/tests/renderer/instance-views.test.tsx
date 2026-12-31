// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProfileScreen } from "../../src/renderer/src/screens/ProfileScreen";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

const modelProfiles = vi.fn();
const setModelProfiles = vi.fn();
const devices = vi.fn();
const revokeSelf = vi.fn();

const defaultProfile = {
  id: "default",
  name: "Default",
  primary: { provider: "example", model: "chat", reasoning: "provider-default", contextWindow: null },
  fallback: null,
};

const clearVoiceDrafts = vi.hoisted(() => vi.fn(async (_prefix: string) => undefined));
vi.mock("../../src/renderer/src/session/voice-drafts", async (original) => ({
  ...(await original<typeof import("../../src/renderer/src/session/voice-drafts")>()),
  clearVoiceDrafts,
}));
vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({
    modelProfiles,
    setModelProfiles,
    models: async () => ({ providers: [{ name: "custom-studio", label: "Studio", baseURL: "", models: [] }], levels: [] }),
    devices,
    routines: async () => [],
    todos: async () => [
      { id: "1", title: "Pay", due: "2020-01-01", description: null, sessionId: null },
      { id: "2", title: "Call", due: null, description: null, sessionId: "s" },
      { id: "3", title: "Other", due: null, description: null, sessionId: "other" },
    ],
    revokeSelf,
    inventory: async () => ({
      mcp: [
        { name: "calendar", active: false, tools: [] },
        { name: "notes", version: "1.2.0", active: true, tools: ["find_note"] },
      ],
      loading: false,
    }),
  }),
}));

beforeEach(() => {
  useAppStore.setState({
    activeId: "desk",
    view: "profile",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
    toasts: [],
  });
  useSessionsStore
    .getState()
    .setSessions("desk", [{ id: "s", name: "Viaje", default: true, createdAt: "", lastAt: "" }]);
  devices.mockReset();
  devices.mockResolvedValue({ devices: [], selfId: null });
  revokeSelf.mockReset();
  revokeSelf.mockResolvedValue(undefined);
  modelProfiles.mockReset();
  modelProfiles.mockResolvedValue([defaultProfile]);
  setModelProfiles.mockReset();
  setModelProfiles.mockImplementation(async (profiles: typeof defaultProfile[]) =>
    profiles.map((profile, index) => ({
      ...profile,
      id: profile.id ?? `p_${index}`,
      fallback: profile.fallback ?? null,
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("lists the linked providers and leads to where they are managed", async () => {
  render(<ProfileScreen />);
  expect(await screen.findByText("Studio")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Manage providers" }));
  expect(useAppStore.getState()).toMatchObject({
    view: "settings",
    settingsSection: "agent",
    settingsFocus: "settings-providers",
  });
});

it("finds a connected tool and protects the local profile", async () => {
  render(<ProfileScreen />);
  const search = await screen.findByRole("searchbox");
  fireEvent.change(search, { target: { value: "find_note" } });
  expect(screen.getByText("find_note").closest("details")?.open).toBe(true);
  expect(screen.queryByText("calendar")).toBeNull();
  fireEvent.change(search, { target: { value: "missing" } });
  expect(screen.getByText("No integrations or tools match.")).toBeTruthy();
  expect(screen.queryByText("Unlink instance")).toBeNull();
  expect(screen.queryByText(/localhost/)).toBeNull();
});

it("confirms the selected remote profile before unlinking", async () => {
  useAppStore.setState({
    instances: [
      { id: "desk", name: "Home", mode: "remote", baseUrl: "https://home.example", createdAt: 1 },
    ],
  });
  render(<ProfileScreen />);
  await screen.findByText("Unlink instance");
  fireEvent.click(screen.getByText("Unlink instance"));
  expect(screen.getByRole("dialog", { name: "Unlink Home?" })).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("lets a local profile revoke another device but not itself", async () => {
  const self = {
    id: "self",
    name: "Laptop",
    revoked: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSeen: "2026-01-02T00:00:00.000Z",
  };
  const other = {
    id: "other",
    name: "Phone",
    revoked: false,
    createdAt: "2026-02-01T00:00:00.000Z",
    lastSeen: null,
  };
  const old = { id: "old", name: "Old tablet", revoked: true, createdAt: null, lastSeen: null };
  devices
    .mockResolvedValueOnce({ devices: [self, other, old], selfId: "self" })
    .mockResolvedValue({ devices: [self, old], selfId: "self" });
  const revoke = vi.fn(async () => undefined);
  vi.stubGlobal("kou", { devices: { revoke } });

  render(<ProfileScreen />);
  expect(await screen.findByText("Phone")).toBeTruthy();
  expect(screen.getByText("Laptop")).toBeTruthy();
  expect(screen.queryByText("Old tablet")).toBeNull();
  expect(screen.getByText("This device")).toBeTruthy();
  expect(screen.getByText("Never connected")).toBeTruthy();

  const buttons = screen.getAllByRole("button", { name: "Unlink" });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]!);
  expect(revoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Unlink" }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("other"));
  await waitFor(() => expect(devices).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByText("Phone")).toBeNull());
  expect(
    useAppStore.getState().toasts.some((toast) => toast.message === "Device unlinked"),
  ).toBe(true);
});

it("shows remote devices read-only with the current device marked", async () => {
  useAppStore.setState({
    instances: [
      { id: "desk", name: "Home", mode: "remote", baseUrl: "https://home.example", createdAt: 1 },
    ],
  });
  devices.mockResolvedValue({
    devices: [
      {
        id: "self",
        name: "Laptop",
        revoked: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastSeen: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "other",
        name: "Phone",
        revoked: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastSeen: null,
      },
    ],
    selfId: "self",
  });

  render(<ProfileScreen />);
  expect(await screen.findByText("Phone")).toBeTruthy();
  expect(screen.getByText("Laptop")).toBeTruthy();
  expect(screen.getByText("This device")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
  expect(screen.getByText("Unlink instance")).toBeTruthy();
});

it("self-revokes remote profiles before removing them and ignores revocation failures", async () => {
  const remove = vi.fn(async () => undefined);
  vi.stubGlobal("kou", {
    instances: { remove, list: async () => ({ instances: [], activeId: null }) },
  });
  const remote = {
    id: "remote",
    name: "Remote",
    mode: "remote" as const,
    baseUrl: "https://home.example",
    createdAt: 1,
  };

  useAppStore.setState({ instances: [remote], activeId: "remote" });
  await useAppStore.getState().removeInstance("remote");
  expect(revokeSelf).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("remote");
  expect(clearVoiceDrafts).toHaveBeenCalledWith("remote:");

  revokeSelf.mockRejectedValueOnce(new Error("offline"));
  remove.mockClear();
  useAppStore.setState({ instances: [remote], activeId: "remote" });
  await useAppStore.getState().removeInstance("remote");
  expect(remove).toHaveBeenCalledWith("remote");

  revokeSelf.mockClear();
  remove.mockClear();
  useAppStore.setState({
    instances: [
      { id: "local", name: "Local", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
    activeId: "local",
  });
  await useAppStore.getState().removeInstance("local");
  expect(revokeSelf).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith("local");
});
