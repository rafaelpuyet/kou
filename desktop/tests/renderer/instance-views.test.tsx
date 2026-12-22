// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallBlock } from "../../src/renderer/src/components/chat/CallBlock";
import { ProfileScreen } from "../../src/renderer/src/screens/ProfileScreen";
import { RoutinesScreen } from "../../src/renderer/src/screens/RoutinesScreen";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

const modelProfiles = vi.fn();
const setModelProfiles = vi.fn();
const setSessionProfile = vi.fn();
const removeProvider = vi.fn();
const devices = vi.fn();
const revokeSelf = vi.fn();

const defaultProfile = {
  id: "default",
  name: "Default",
  primary: { provider: "example", model: "chat", reasoning: "provider-default", contextWindow: null },
  fallback: null,
};

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({
    routines: async () => [
      {
        name: "Inbox",
        prompt: "Review mail",
        schedule: "events",
        eventIntervalMs: 30000,
        next: "",
        paused: false,
      },
      { name: "Weather", prompt: "Read the forecast", schedule: "Monday", next: "", paused: false },
      {
        name: "Agenda",
        prompt: "Read my calendar",
        schedule: "Tuesday",
        next: "",
        sessionId: "s",
        paused: true,
      },
    ],
    connectors: async () => [],
    modelProfiles,
    setModelProfiles,
    setSessionProfile,
    removeProvider,
    devices,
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

it("shows event polling separately from scheduled runs", async () => {
  render(<RoutinesScreen />);
  fireEvent.click(await screen.findByRole("button", { name: /Inbox/ }));
  expect(screen.getByText("By event")).toBeTruthy();
  expect(screen.getByText(/Checks every 30/)).toBeTruthy();
});

it("combines routine filters with session search, opens the detail and recovers from no matches", async () => {
  render(<RoutinesScreen />);
  fireEvent.click(await screen.findByRole("button", { name: "Paused 1" }));
  expect(screen.queryByText("Weather")).toBeNull();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "viaje" } });
  const agenda = screen.getByRole("button", { name: /Agenda/ });
  fireEvent.click(agenda);
  expect(agenda.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Read my calendar")).toBeTruthy();
  fireEvent.change(search, { target: { value: "unknown" } });
  fireEvent.click(screen.getByText("Clear filters"));
  expect(screen.getByText("Weather")).toBeTruthy();
});

it("chooses the session model profile, edits profiles and protects the local profile", async () => {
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
  render(<ProfileScreen />);
  const select = (await screen.findByLabelText("Model profile")) as HTMLSelectElement;
  expect(select.value).toBe("default");
  fireEvent.change(select, { target: { value: "p_deep" } });
  await waitFor(() => expect(setSessionProfile).toHaveBeenCalledWith("s", "p_deep"));
  await waitFor(() =>
    expect(
      useSessionsStore.getState().byInstance.desk?.list.find((session) => session.id === "s")
        ?.modelProfile,
    ).toBe("p_deep"),
  );
  expect((screen.getByLabelText("Model profile") as HTMLSelectElement).value).toBe("p_deep");
  fireEvent.click(screen.getByRole("button", { name: "Edit model profiles" }));
  expect(useAppStore.getState()).toMatchObject({
    view: "settings",
    settingsSection: "agent",
    settingsFocus: "settings-model-profiles",
  });

  const search = await screen.findByRole("searchbox");
  fireEvent.change(search, { target: { value: "find_note" } });
  expect(screen.getByText("find_note").closest("details")?.open).toBe(true);
  expect(screen.queryByText("calendar")).toBeNull();
  fireEvent.change(search, { target: { value: "missing" } });
  expect(screen.getByText("No servers or tools match.")).toBeTruthy();
  expect(screen.queryByText("Unlink profile")).toBeNull();
  expect(screen.queryByText(/localhost/)).toBeNull();
});

it("confirms the selected remote profile before unlinking", async () => {
  useAppStore.setState({
    instances: [
      { id: "desk", name: "Home", mode: "remote", baseUrl: "https://home.example", createdAt: 1 },
    ],
  });
  render(<ProfileScreen />);
  await screen.findByLabelText("Model profile");
  expect(screen.queryByText("Change or add")).toBeNull();
  fireEvent.click(screen.getByText("Unlink profile"));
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
  expect(screen.getByText("Unlink profile")).toBeTruthy();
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

it("searches a past transcript without downloading the recording", () => {
  const turns = ["Coffee", "Tea"].map((text, at) => ({
    text,
    at,
    role: "user",
    tool: "",
    detail: "",
  }));
  render(
    <CallBlock
      activeId="desk"
      item={{
        kind: "call",
        key: "log",
        id: 8,
        at: 1,
        durationSeconds: 11,
        turns,
        callId: "",
        audio: "",
        originKind: "",
        originTitle: "",
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Call ·/ }));
  const dialog = screen.getByRole("region");
  expect(dialog.textContent).toContain("Coffee");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "tea" } });
  expect(dialog.textContent).not.toContain("Coffee");
  expect(dialog.textContent).toContain("Tea");
  fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
  expect(screen.queryByRole("region")).toBeNull();
});
