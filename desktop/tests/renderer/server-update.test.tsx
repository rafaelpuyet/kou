// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerSettings } from "../../src/renderer/src/api/models";
import { ServerUpdate } from "../../src/renderer/src/components/screens/ServerUpdate";
import { I18nProvider } from "../../src/renderer/src/i18n";
import { VaultSettings } from "../../src/renderer/src/components/screens/VaultSettings";
import { SettingsScreen } from "../../src/renderer/src/screens/SettingsScreen";
import { useAppStore } from "../../src/renderer/src/store/app";
import type { UpdateStatus } from "../../src/shared/update";

const api = vi.hoisted(() => ({
  settings: vi.fn(),
  models: vi.fn(),
  permissions: vi.fn(),
  inventory: vi.fn(),
  modelProfiles: vi.fn(),
  usage: vi.fn(),
  tunnel: vi.fn(),
  devices: vi.fn(async () => ({ devices: [], selfId: null })),
  serverUpdate: vi.fn(),
  applyServerUpdate: vi.fn(),
  vaultStatus: vi.fn(),
  vaultCredentials: vi.fn(),
  addVaultCredential: vi.fn(async () => undefined),
  updateVaultCredential: vi.fn(async () => undefined),
  setVaultAuto: vi.fn(async () => undefined),
  unlockVault: vi.fn(),
  lockVault: vi.fn(async () => undefined),
  vaultIcon: vi.fn(async () => ""),
}));

vi.mock("../../src/renderer/src/session/manager", () => ({ apiFor: async () => api }));

function serverSettings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    voice: {
      provider: "phonon",
      voice: "F2",
      language: "es",
      speed: 1.2,
      engines: ["phonon"],
      openai: { baseUrl: "", model: "", voice: "alloy", format: "mp3", hasKey: false },
      models: {
        stt: { state: "idle", progress: null, model: "cohere-transcribe-2.0-nano", error: "" },
        tts: { state: "idle", progress: null, model: "phonon", error: "" },
      },
    },
    stt: { provider: "auto", language: "es", model: "", baseUrl: "", hasKey: false },
    memory: {
      embedder: { provider: "local", baseUrl: "", model: "", hasKey: false },
      reranker: { provider: "local", baseUrl: "", model: "", hasKey: false },
      models: {
        embedder: { state: "idle", progress: null, model: "embed", error: "" },
        reranker: { state: "idle", progress: null, model: "rerank", error: "" },
      },
    },
    telemetry: { enabled: true },
    ...overrides,
  };
}

function status(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: "1.0.0",
    latest: "2.0.0",
    available: true,
    canUpdate: true,
    state: "idle",
    ...overrides,
  };
}

function baseMocks() {
  api.settings.mockResolvedValue(serverSettings());
  api.models.mockResolvedValue(null);
  api.permissions.mockResolvedValue({ tools: [], exec: { ask: [], deny: [] } });
  api.inventory.mockResolvedValue({ mcp: [], loading: false });
  api.modelProfiles.mockResolvedValue([]);
  api.usage.mockResolvedValue(null);
  api.tunnel.mockResolvedValue(null);
  api.vaultStatus.mockResolvedValue({
    hasPin: false,
    unlocked: false,
    locked: false,
    legacy: false,
    lockoutUntil: null,
    retryAfterSeconds: 0,
  });
  api.vaultCredentials.mockResolvedValue([]);
}

function setInstance(mode: "remote" | "local") {
  useAppStore.setState({
    activeId: "remote",
    settingsSection: "remote",
    instances: [
      {
        id: "remote",
        name: mode === "remote" ? "Docker" : "Home",
        mode,
        baseUrl: "https://home.example",
        createdAt: 1,
      },
    ],
  });
}

function remoteSection(): HTMLElement {
  const section = document.querySelector("#settings-remote");
  if (!section) throw new Error("missing remote section");
  return section as HTMLElement;
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
  baseMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  for (const fn of Object.values(api)) fn.mockReset();
  useAppStore.setState(useAppStore.getInitialState());
});

it("shows the pairing code only while the person asks for it", async () => {
  api.serverUpdate.mockResolvedValue(status());
  api.tunnel.mockResolvedValue({ available: true, enabled: true, url: "https://kou.example.com", code: "ABCD2345", expiresAt: Date.now() + 60_000 });
  setInstance("remote");

  render(<SettingsScreen />);
  const section = await waitFor(() => remoteSection());
  const show = await within(section).findByRole("button", { name: "Show QR code" });
  expect(within(section).queryByRole("img", { name: "Scan to pair" })).toBeNull();
  expect(within(section).queryByText("ABCD2345")).toBeNull();
  fireEvent.click(show);
  expect(within(section).getByRole("img", { name: "Scan to pair" })).toBeTruthy();
  expect(within(section).getByText("ABCD2345")).toBeTruthy();
  fireEvent.click(within(section).getByRole("button", { name: "Hide QR code" }));
  expect(within(section).queryByRole("img", { name: "Scan to pair" })).toBeNull();
  expect(within(section).queryByText("ABCD2345")).toBeNull();
});

it("shows the update action for a remote server and applies it", async () => {
  api.serverUpdate.mockResolvedValue(status());
  api.applyServerUpdate.mockResolvedValue(status({ state: "applying" }));
  setInstance("remote");

  render(<SettingsScreen />);
  const section = await waitFor(() => remoteSection());
  const button = await within(section).findByRole("button", { name: "Update server" });
  expect(within(section).getByText("1.0.0")).toBeTruthy();
  expect(within(section).getByText("2.0.0")).toBeTruthy();
  expect(api.serverUpdate).toHaveBeenCalledWith();

  fireEvent.click(button);
  await waitFor(() => expect(api.applyServerUpdate).toHaveBeenCalledTimes(1));
  const applying = await within(section).findByRole("button", { name: "Updating…" });
  expect((applying as HTMLButtonElement).disabled).toBe(true);
});

it("explains when the remote server cannot update itself", async () => {
  api.serverUpdate.mockResolvedValue(status({ canUpdate: false }));
  setInstance("remote");

  render(<SettingsScreen />);
  const section = await waitFor(() => remoteSection());
  expect(
    await within(section).findByText(
      "This server cannot update itself. Update its Docker image or its dependencies on the computer where it runs.",
    ),
  ).toBeTruthy();
  expect(within(section).queryByRole("button", { name: "Update server" })).toBeNull();
});

it("shows when the remote server is up to date", async () => {
  api.serverUpdate.mockResolvedValue(
    status({ latest: null, available: false, canUpdate: false, state: "idle" }),
  );
  setInstance("remote");

  render(<SettingsScreen />);
  const section = await waitFor(() => remoteSection());
  expect(await within(section).findByText("Up to date")).toBeTruthy();
  expect(within(section).queryByRole("button", { name: "Update server" })).toBeNull();
});

it("retries when the update status request fails", async () => {
  api.serverUpdate
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(status({ latest: null, available: false, canUpdate: false }));
  setInstance("remote");

  render(<SettingsScreen />);
  const section = await waitFor(() => remoteSection());
  const retry = await within(section).findByRole("button", { name: "Retry" });
  expect(within(section).getByText("Could not check the server update: offline")).toBeTruthy();

  fireEvent.click(retry);
  expect(await within(section).findByText("Up to date")).toBeTruthy();
  expect(api.serverUpdate).toHaveBeenLastCalledWith(true);
});

it("does not show or query the server update block for a local profile", async () => {
  setInstance("local");

  render(<SettingsScreen />);
  await waitFor(() => expect(api.settings).toHaveBeenCalled());
  const section = remoteSection();
  expect(within(section).queryByText("Server update")).toBeNull();
  expect(within(section).queryByRole("button", { name: "Update server" })).toBeNull();
  expect(api.serverUpdate).not.toHaveBeenCalled();
});

it("polls after applying until the server reports the new version", async () => {
  vi.useFakeTimers();
  api.serverUpdate
    .mockResolvedValueOnce(status())
    .mockResolvedValueOnce(
      status({ current: "2.0.0", latest: "2.0.0", available: false, canUpdate: false }),
    );
  api.applyServerUpdate.mockResolvedValueOnce(status({ state: "applying" }));

  const flush = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  render(
    <I18nProvider locale="en">
      <ServerUpdate activeId="remote" />
    </I18nProvider>,
  );
  await flush();
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Update server" }));
  await flush();
  await flush();
  expect(api.applyServerUpdate).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Updating…" })).toBeTruthy();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  await flush();
  expect(screen.getByText("Up to date")).toBeTruthy();
  expect(screen.getAllByText("2.0.0")).toHaveLength(2);
  expect(api.serverUpdate).toHaveBeenCalledTimes(2);
});

async function openVault() {
  const status = { hasPin: true, unlocked: true, locked: false, legacy: false, lockoutUntil: null, retryAfterSeconds: 0 };
  api.vaultStatus.mockResolvedValue(status);
  api.unlockVault.mockResolvedValue(status);
  setInstance("remote");
  const view = render(<VaultSettings />);
  // An approval may have left it open: this screen asks all the same.
  fireEvent.change(await screen.findByLabelText("6-digit PIN"), { target: { value: "123456" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("button", { name: "Add login" });
  return view;
}

it("edits what is saved with the PIN of the visit and locks the vault on leaving", async () => {
  api.vaultCredentials.mockResolvedValue([{ id: "a", title: "Shop", type: "login", last4: "", expiry: "", identifier: "me", domain: "example.com", auto: null }]);
  const { unmount } = await openVault();
  await waitFor(() => expect(api.vaultIcon).toHaveBeenCalledWith("a"));
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByLabelText<HTMLInputElement>("Username or email").value).toBe("me");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Store" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(api.updateVaultCredential).toHaveBeenCalledWith("a", { type: "login", title: "Store", identifier: "me", password: "", domain: "example.com" }, "123456"),
  );
  await waitFor(() => expect(screen.queryByLabelText("Title")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "When to ask" }));
  fireEvent.click(screen.getByRole("radio", { name: "Sign in without asking" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.setVaultAuto).toHaveBeenCalledWith("a", expect.anything(), "123456"));
  expect(api.lockVault).not.toHaveBeenCalled();
  unmount();
  await waitFor(() => expect(api.lockVault).toHaveBeenCalledTimes(1));
});

it("saves a card without asking for a website, which only a login has", async () => {
  await openVault();
  fireEvent.click(await screen.findByRole("button", { name: "Add login" }));
  expect(screen.getByLabelText("Domain")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add card" }));
  expect(screen.queryByLabelText("Domain")).toBeNull();
  const card = { Title: "Visa", "Card number": "4111 1111 1111 1111", "Expiry (MM/YY)": "12/30", CVV: "123" };
  for (const [label, value] of Object.entries(card)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(api.addVaultCredential).toHaveBeenCalledWith({ type: "card", title: "Visa", number: "4111 1111 1111 1111", expiry: "12/30", cvv: "123" }),
  );
});
