// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProfileScreen } from "../../src/renderer/src/screens/ProfileScreen";
import { parseHistoryPage } from "../../src/renderer/src/api/models";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

const modelProfiles = vi.fn();
const setModelProfiles = vi.fn();
const setSessionProfile = vi.fn();
const removeProvider = vi.fn();
const devices = vi.fn();
const history = vi.fn();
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
    connectors: async () => [],
    modelProfiles,
    setModelProfiles,
    setSessionProfile,
    removeProvider,
    devices,
    history,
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
  setSessionProfile.mockReset();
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
  removeProvider.mockReset();
});

it.each(["manual", "saved", "rollback"])(
  "changes the local provider without pairing again (%s)",
  async (mode) => {
    const saved = { provider: "example", name: "Custom", model: "example/chat", fallback: "backup", baseUrl: "" };
    const switchProvider = vi.fn(async (next) => (typeof next === "number" ? saved : next));
    vi.stubGlobal("kou", {
      host: { providers: async () => [saved], switchProvider, config: async () => null },
    });
    const original = HTMLDialogElement.prototype.showModal;
    const close = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    try {
      render(<ProfileScreen />);
      fireEvent.click(await screen.findByText("Change or add"));
      if (mode === "manual") {
        fireEvent.click(await screen.findByText("Set up a provider manually"));
        fireEvent.click(await screen.findByText("OpenAI compatible"));
        fireEvent.change(document.querySelector("#onboarding-provider-name")!, {
          target: { value: "Local test" },
        });
        fireEvent.change(document.querySelector("#onboarding-base-url")!, {
          target: { value: "http://localhost:1234/v1" },
        });
        fireEvent.change(document.querySelector("#onboarding-model")!, {
          target: { value: "custom-model" },
        });
        fireEvent.click(screen.getByText("Save and use"));
        await waitFor(() =>
          expect(setModelProfiles).toHaveBeenCalledWith([
            {
              id: "default",
              name: "Default",
              primary: {
                provider: "openai-compatible",
                model: "custom-model",
                reasoning: "provider-default",
                contextWindow: null,
              },
              fallback: null,
            },
          ]),
        );
        expect(switchProvider).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "openai-compatible",
            name: "Local test",
            model: "custom-model",
          }),
          { model: "example/chat", fallback: "" },
        );
      } else {
        await screen.findByText("Custom");
        if (mode === "rollback") setModelProfiles.mockRejectedValueOnce(new Error("invalid model"));
        fireEvent.click(screen.getByText("Use"));
        await waitFor(() =>
          expect(setModelProfiles).toHaveBeenCalledWith([
            {
              id: "default",
              name: "Default",
              primary: {
                provider: "example",
                model: "chat",
                reasoning: "provider-default",
                contextWindow: null,
              },
              fallback: {
                provider: "example",
                model: "backup",
                reasoning: "provider-default",
                contextWindow: null,
              },
            },
          ]),
        );
        expect(switchProvider).toHaveBeenCalledTimes(mode === "rollback" ? 2 : 1);
      }
    } finally {
      HTMLDialogElement.prototype.showModal = original;
      HTMLDialogElement.prototype.close = close;
    }
  },
);

it.each(["saved", "active"])(
  "removes a provider only after confirming (%s)",
  async (mode) => {
    const saved = { provider: "example", name: "Custom", model: "example/chat", fallback: "", baseUrl: "" };
    const removeSaved = vi.fn(async () => undefined);
    const clearActive = vi.fn(async () => undefined);
    vi.stubGlobal("kou", {
      host: {
        providers: async () => [saved],
        switchProvider: vi.fn(),
        config: async () => null,
        removeProvider: removeSaved,
        clearActiveProvider: clearActive,
      },
    });
    const original = HTMLDialogElement.prototype.showModal;
    const close = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    try {
      render(<ProfileScreen />);
      fireEvent.click(await screen.findByText("Change or add"));
      const removes = await screen.findAllByRole("button", { name: "Remove" });
      fireEvent.click(mode === "saved" ? removes[1]! : removes[0]!);
      expect(removeProvider).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
      if (mode === "saved") {
        await waitFor(() => expect(removeProvider).toHaveBeenCalledWith("example"));
        await waitFor(() => expect(removeSaved).toHaveBeenCalledWith(0));
        expect(clearActive).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(removeProvider).toHaveBeenCalledWith("example"));
        await waitFor(() => expect(clearActive).toHaveBeenCalledTimes(1));
        expect(removeSaved).not.toHaveBeenCalled();
      }
    } finally {
      HTMLDialogElement.prototype.showModal = original;
      HTMLDialogElement.prototype.close = close;
    }
  },
);

it("shows what a session shared, its pending work and its model profile", async () => {
  modelProfiles.mockResolvedValue([
    defaultProfile,
    {
      id: "p_deep",
      name: "Deep",
      primary: { provider: "example", model: "deep", reasoning: "high", contextWindow: null },
      fallback: null,
    },
  ]);
  setSessionProfile.mockResolvedValue({
    id: "s",
    name: "Viaje",
    default: true,
    createdAt: "",
    lastAt: "",
    modelProfile: "p_deep",
  });
  const page = (messages: object[], before: number | null) =>
    parseHistoryPage({ messages: messages.map((message) => ({ kind: "user", at: new Date().toISOString(), ...message })), cursor: 9, before });
  history
    .mockResolvedValueOnce(page([{ id: 8, text: "Read https://example.com/guide. Not https://[ but https://example.com/100%" }], 5))
    .mockResolvedValueOnce(
      page([{ id: 2, text: "", attachment: { path: "/m/plan.txt", name: "plan.txt", mime: "text/plain", bytes: 20 } }], null),
    );
  useAppStore.setState({ view: "session" });
  render(<ProfileScreen />);
  expect(await screen.findByText("2 open, 1 overdue")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Files 1" }));
  expect(screen.getByText("plan.txt")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Links 2" }));
  expect(screen.getByTitle("https://example.com/guide")).toBeTruthy();
  expect(screen.getByTitle("https://example.com/100%").textContent).toContain("/100%");
  expect(history).toHaveBeenLastCalledWith(expect.objectContaining({ before: 5, sessionId: "s" }));

  fireEvent.click(screen.getByRole("button", { name: "Model profile" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Deep/ }));
  await waitFor(() => expect(setSessionProfile).toHaveBeenCalledWith("s", "p_deep"));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Model profile" }).textContent).toContain("Deep"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Model profile" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit model profiles" }));
  expect(useAppStore.getState()).toMatchObject({
    view: "settings",
    settingsSection: "agent",
    settingsFocus: "settings-model-profiles",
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
  expect(screen.queryByText("Change or add")).toBeNull();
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
  vi.stubGlobal("kou", { devices: { revoke }, host: { config: async () => null } });

  render(<ProfileScreen />);
  expect(await screen.findByText("Phone")).toBeTruthy();
  expect(screen.getByText("Laptop")).toBeTruthy();
  expect(screen.queryByText("Old tablet")).toBeNull();
  expect(screen.getByText("This device")).toBeTruthy();
  expect(screen.getByText("Never connected")).toBeTruthy();

  const buttons = screen.getAllByRole("button", { name: "Revoke" });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]!);
  expect(revoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("other"));
  await waitFor(() => expect(devices).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByText("Phone")).toBeNull());
  expect(
    useAppStore.getState().toasts.some((toast) => toast.message === "Device access revoked"),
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
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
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
