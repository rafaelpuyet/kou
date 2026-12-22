// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, ServerSettings } from "../../src/renderer/src/api/models";
import { SettingsScreen } from "../../src/renderer/src/screens/SettingsScreen";
import { ModelFields } from "../../src/renderer/src/components/screens/ModelFields";
import { defaultPrefs } from "../../src/renderer/src/lib/bridge";
import { useAppStore } from "../../src/renderer/src/store/app";

const api = vi.hoisted(() => ({
  settings: vi.fn(),
  models: vi.fn(),
  setSettings: vi.fn(),
  permissions: vi.fn(),
  setPermissions: vi.fn(),
  modelProfiles: vi.fn(),
  setModelProfiles: vi.fn(),
  inventory: vi.fn(),
  voicePrepare: vi.fn(),
  memoryPrepare: vi.fn(),
  usage: vi.fn(),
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
        embedder: {
          state: "idle",
          progress: null,
          model: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
          error: "",
        },
        reranker: {
          state: "idle",
          progress: null,
          model: "onnx-community/Qwen3-Reranker-0.6B-ONNX",
          error: "",
        },
      },
    },
    compactionThreshold: 0.8,
    telemetry: { enabled: true },
    ...overrides,
  };
}

const defaultProfile: ModelProfile = {
  id: "default",
  name: "Default",
  primary: { provider: "oc-go", model: "main/model", reasoning: "provider-default", contextWindow: null },
  fallback: null,
};

const scrollTo = vi.fn();

beforeEach(() => {
  scrollTo.mockClear();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    value: scrollTo,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(HTMLElement.prototype, "animate", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  api.settings.mockReset();
  api.models.mockReset();
  api.setSettings.mockReset();
  api.permissions.mockReset();
  api.setPermissions.mockReset();
  api.modelProfiles.mockReset();
  api.setModelProfiles.mockReset();
  api.inventory.mockReset();
  api.voicePrepare.mockReset();
  api.memoryPrepare.mockReset();
  api.usage.mockReset();
  useAppStore.setState(useAppStore.getInitialState());
});
it("leaves a previously disabled local server off until requested and never offers shutdown", async () => {
  let enabled = false;
  const set = vi.fn(async (patch: { hostEnabled: boolean }) => {
    enabled = patch.hostEnabled;
    return { ...defaultPrefs, ...patch };
  });
  vi.stubGlobal("kou", {
    onEvent: () => () => {},
    prefs: { set },
    host: { status: async () => ({ enabled, state: enabled ? "running" : "stopped" }) },
  });

  render(<SettingsScreen />);
  fireEvent.click(screen.getByRole("button", { name: "This computer" }));
  const enable = await screen.findByRole("button", { name: "Enable local server" });
  expect(set).not.toHaveBeenCalled();
  fireEvent.click(enable);
  await waitFor(() => expect(screen.getByText("Running")).toBeTruthy());
  expect(set).toHaveBeenCalledWith({ hostEnabled: true });
  const server = document.querySelector("#settings-server") as HTMLElement;
  expect(within(server).getByText("Kou updates")).toBeTruthy();
  expect(within(server).getAllByRole("button").map((button) => button.textContent?.trim())).toEqual([
    "Check for updates",
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Desktop" }));
  expect(document.querySelector("#settings-desktop .settings-updates")).toBeNull();
  expect(set).toHaveBeenCalledTimes(1);
});

it("lets a custom model id be typed in the model picker", () => {
  const onModel = vi.fn();
  render(
    <ModelFields
      idPrefix="settings"
      catalog={{
        providers: [
          {
            name: "openai-compatible",
            baseURL: "http://localhost:1234/v1",
            models: [{ id: "listed-model", context: null, images: false, reasoning: null }],
          },
        ],
        levels: ["low", "medium", "high"],
        currentModel: "",
        currentReasoning: "",
      }}
      model=""
      reasoning=""
      fallback=""
      onModel={onModel}
      onReasoning={() => {}}
      onFallback={() => {}}
    />,
  );
  fireEvent.click(document.querySelector("#settings-model")!);
  fireEvent.change(screen.getByLabelText("Search or type a model"), {
    target: { value: "custom/model-id" },
  });
  fireEvent.click(screen.getByRole("option", { name: 'Use "custom/model-id"' }));
  expect(onModel).toHaveBeenCalledWith("custom/model-id");
});

it("offers fallback reasoning only when a fallback model is chosen", () => {
  const onFallbackReasoning = vi.fn();
  const catalog = {
    providers: [],
    levels: ["low", "medium", "high"],
    currentModel: "",
    currentReasoning: "",
  };
  const base = {
    idPrefix: "settings",
    catalog,
    model: "main/model",
    reasoning: "high",
    fallbackReasoning: "provider-default",
    onModel: () => {},
    onReasoning: () => {},
    onFallback: () => {},
    onFallbackReasoning,
  };
  const { rerender } = render(<ModelFields {...base} fallback="" />);
  expect(document.querySelector("#settings-fallback-reasoning")).toBeNull();

  rerender(<ModelFields {...base} fallback="backup/model" />);
  const group = document.querySelector("#settings-fallback-reasoning") as HTMLElement;
  fireEvent.click(within(group).getByText("Medium"));
  expect(onFallbackReasoning).toHaveBeenCalledWith("medium");
});

it("saves the compaction threshold from the settings screen", async () => {
  let saved = serverSettings({ compactionThreshold: 0.8 });
  api.settings.mockResolvedValue(saved);
  api.modelProfiles.mockResolvedValue([defaultProfile]);
  api.setSettings.mockImplementation(async (patch: { compactionThreshold?: number }) => {
    if (patch.compactionThreshold !== undefined) {
      saved = serverSettings({ compactionThreshold: patch.compactionThreshold });
    }
    return saved;
  });
  useAppStore.setState({
    activeId: "desk",
    settingsSection: "agent",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });

  render(<SettingsScreen />);
  const slider = (await waitFor(() => {
    const node = document.querySelector("#settings-compaction");
    if (!node) throw new Error("missing compaction slider");
    return node as HTMLInputElement;
  })) as HTMLInputElement;
  fireEvent.change(slider, { target: { value: "0.9" } });
  const agent = document.querySelector("#settings-agent") as HTMLElement;
  const save = within(agent).getByRole("button", { name: "Save" }) as HTMLButtonElement;
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.setSettings).toHaveBeenCalledWith({ compactionThreshold: 0.9 }),
  );
});

it("switches tabs by click, store request and search while hiding other sections", async () => {
  api.settings.mockResolvedValue(serverSettings());
  api.modelProfiles.mockResolvedValue([defaultProfile]);
  useAppStore.setState({
    activeId: "desk",
    screen: "app",
    view: "settings",
    settingsSectionRequest: 0,
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });
  render(<SettingsScreen />);
  const appearance = document.querySelector("#settings-appearance") as HTMLElement;
  const memory = document.querySelector("#settings-memory") as HTMLElement;
  const agent = document.querySelector("#settings-agent") as HTMLElement;
  expect(appearance.hidden).toBe(false);
  expect(memory.hidden).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  expect(memory.hidden).toBe(false);
  expect(appearance.hidden).toBe(true);
  expect(screen.getByRole("button", { name: "Memory" }).getAttribute("aria-current")).toBe("true");
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 0 });

  act(() => {
    useAppStore.getState().openSettings("server");
  });
  await waitFor(() => {
    expect((document.querySelector("#settings-server") as HTMLElement).hidden).toBe(false);
    expect(memory.hidden).toBe(true);
  });
  expect(screen.getByRole("button", { name: "This computer" }).getAttribute("aria-current")).toBe("true");

  await waitFor(() => expect(document.querySelector("#settings-compaction")).toBeTruthy());
  const search = screen.getByLabelText("Search settings");
  fireEvent.change(search, { target: { value: "Summarize conversation" } });
  fireEvent.keyDown(search, { key: "Enter" });
  await waitFor(() => expect(agent.hidden).toBe(false));
  expect(document.activeElement).toBe(document.querySelector("#settings-compaction"));
});

it("focuses the model profiles editor when settings opens with a focus request", async () => {
  api.settings.mockResolvedValue(serverSettings());
  api.modelProfiles.mockResolvedValue([defaultProfile]);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  useAppStore.setState({
    activeId: "desk",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });
  render(<SettingsScreen />);
  act(() => {
    useAppStore.getState().openSettings("agent", "settings-model-profiles");
  });
  const target = await waitFor(() => {
    const node = document.getElementById("settings-model-profiles");
    if (!node) throw new Error("missing model profiles editor");
    return node;
  });
  await waitFor(() => expect(document.activeElement).toBe(target));
  expect((document.querySelector("#settings-agent") as HTMLElement).hidden).toBe(false);
});

it("saves semantic search settings and never offers to disable embeddings", async () => {
  let saved = serverSettings();
  api.settings.mockResolvedValue(saved);
  api.modelProfiles.mockResolvedValue([defaultProfile]);
  api.models.mockResolvedValue({
    providers: [],
    levels: ["low", "medium", "high"],
    currentModel: "",
    currentReasoning: "",
  });
  api.setSettings.mockImplementation(
    async (patch: { memory?: { reranker?: { provider?: string } } }) => {
      if (patch.memory?.reranker?.provider === "off") {
        saved = serverSettings({
          memory: {
            ...saved.memory,
            reranker: { provider: "off", baseUrl: "", model: "", hasKey: false },
          },
        });
      }
      return saved;
    },
  );
  useAppStore.setState({
    activeId: "desk",
    settingsSection: "memory",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });

  render(<SettingsScreen />);
  await waitFor(() => expect(document.querySelector("#settings-memory")).toBeTruthy());
  const section = document.querySelector("#settings-memory") as HTMLElement;
  const groups = within(section).getAllByRole("group");
  expect(
    Array.from(groups[0]!.querySelectorAll<HTMLInputElement>("input[type=radio]")).map((input) => input.value),
  ).toEqual(["local", "http"]);
  expect(
    Array.from(groups[1]!.querySelectorAll<HTMLInputElement>("input[type=radio]")).map((input) => input.value),
  ).toEqual(["local", "http", "off"]);
  fireEvent.click(groups[1]!.querySelector("input[value=off]")!);
  const save = within(section).getByRole("button", { name: "Save" }) as HTMLButtonElement;
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.setSettings).toHaveBeenCalledWith({
      memory: {
        embedder: { provider: "local", baseUrl: "", model: "" },
        reranker: { provider: "off", baseUrl: "", model: "" },
      },
    }),
  );
});
