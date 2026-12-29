// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../src/renderer/src/api/client";
import type { ModelProfile, ServerSettings } from "../../src/renderer/src/api/models";
import { SettingsScreen } from "../../src/renderer/src/screens/SettingsScreen";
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
    telemetry: { enabled: true },
    ...overrides,
  };
}

const defaultProfile: ModelProfile = {
  id: "default",
  name: "Default",
  primary: { provider: "oc-go", model: "main/model", reasoning: "provider-default", contextWindow: 64000 },
  fallback: null,
};

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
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
function baseMocks() {
  api.settings.mockResolvedValue(serverSettings());
  api.models.mockResolvedValue({
    providers: [
      {
        name: "oc-go",
        baseURL: "https://example.test/v1",
        models: [{ id: "main/model", context: 128000, images: false, reasoning: true, reasoningLevels: ["low", "max"] }],
      },
      {
        name: "openai",
        baseURL: "https://example.test/v1",
        models: ["gpt-5", "gpt-5-mini"].map((id) => ({ id: `openai/${id}`, context: null, images: false, reasoning: true, reasoningLevels: ["low", "high"] })),
      },
    ],
    levels: ["low", "medium", "high"],
    currentModel: "main/model",
    currentReasoning: "provider-default",
  });
  api.permissions.mockResolvedValue({
    tools: [
      {
        name: "memory",
        actions: ["search", "write"],
        default: "auto",
        rules: {},
      },
      { name: "read", actions: [], default: "auto", rules: {} },
    ],
    exec: { ask: [], deny: [] },
  });
  api.inventory.mockResolvedValue({ mcp: [], loading: false });
  api.modelProfiles.mockResolvedValue([defaultProfile]);
}

it("changes a per-action permission immediately and sends only that tool rule", async () => {
  baseMocks();
  let snapshot = await api.permissions();
  api.setPermissions.mockImplementation(async (patch: {
    tools?: Record<string, unknown>;
  }) => {
    const memory = patch.tools?.memory as Record<string, string> | undefined;
    const readRule = patch.tools?.read;
    snapshot = {
      ...snapshot,
      tools: snapshot.tools.map((tool: { name: string; default: string }) => {
        if (tool.name === "memory" && memory !== undefined) return { ...tool, rules: memory };
        if (tool.name === "read" && typeof readRule === "string") return { ...tool, default: readRule };
        return tool;
      }),
    };
    return snapshot;
  });
  useAppStore.setState({
    activeId: "desk",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });
  render(<SettingsScreen />);
  fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
  const permissions = document.querySelector("#settings-permissions") as HTMLElement;
  const memoryToggle = await within(permissions).findByRole("button", { name: /^Memory/ });
  expect(memoryToggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("radiogroup", { name: "Permission for Memory: Write" })).toBeNull();
  fireEvent.click(memoryToggle);
  expect(memoryToggle.getAttribute("aria-expanded")).toBe("true");
  const memoryWrite = await screen.findByRole("radiogroup", { name: "Permission for Memory: Write" });
  fireEvent.click(within(memoryWrite).getByRole("radio", { name: "Block" }));
  await waitFor(() =>
    expect(api.setPermissions).toHaveBeenCalledWith({ tools: { memory: { write: "deny" } } }),
  );
  await waitFor(() =>
    expect(
      (
        within(screen.getByRole("radiogroup", { name: "Permission for Memory: Write" })).getByRole(
          "radio",
          { name: "Block" },
        ) as HTMLInputElement
      ).checked,
    ).toBe(true),
  );
  const read = screen.getByRole("radiogroup", { name: "Permission for Reading files" });
  fireEvent.click(within(read).getByRole("radio", { name: "Ask" }));
  await waitFor(() =>
    expect(api.setPermissions).toHaveBeenCalledWith({ tools: { read: "ask" } }),
  );
  await waitFor(() =>
    expect(
      (
        within(screen.getByRole("radiogroup", { name: "Permission for Reading files" })).getByRole("radio", {
          name: "Ask",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true),
  );
  const collapsedToggle = within(permissions).getByRole("button", { name: /^Memory/ });
  fireEvent.click(collapsedToggle);
  expect(collapsedToggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("radiogroup", { name: "Permission for Memory: Write" })).toBeNull();
});

it("names tools and actions in the person's words and leaves an unknown one with its own name", async () => {
  baseMocks();
  api.permissions.mockResolvedValue({
    tools: [
      { name: "widget", actions: ["rules", "show"], default: "auto", rules: {} },
      { name: "skill", actions: ["view", "list", "reset"], default: "auto", rules: {} },
      { name: "acme_notes", actions: ["sync_all"], default: "auto", rules: {} },
    ],
    exec: { ask: [], deny: [] },
  });
  api.setPermissions.mockResolvedValue(await api.permissions());
  useAppStore.setState({
    activeId: "desk",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });
  render(<SettingsScreen />);
  fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
  const section = document.querySelector("#settings-permissions") as HTMLElement;
  const widgetToggles = await within(section).findAllByRole("button", { name: /^Widget/ });
  expect(widgetToggles).toHaveLength(1);
  expect(screen.queryByRole("radiogroup", { name: "Permission for Widget: Show" })).toBeNull();
  fireEvent.click(widgetToggles[0]!);
  fireEvent.click(within(section).getByRole("button", { name: /^Skill/ }));
  fireEvent.click(within(section).getByRole("button", { name: /^Acme notes/ }));
  const groups = await screen.findAllByRole("radiogroup", { name: "Permission for Widget: Show" });
  expect(groups).toHaveLength(1);
  expect(within(section).getAllByText("Read the rules")).toHaveLength(1);
  expect(within(section).getAllByText("Show")).toHaveLength(1);
  expect(within(section).getByText("View")).toBeTruthy();
  expect(within(section).getByText("See the list")).toBeTruthy();
  expect(within(section).getByText("Sync all")).toBeTruthy();
  expect(within(section).getByText("Reset")).toBeTruthy();
  expect(section.textContent).not.toContain("Widget.rules");
  expect(section.textContent).not.toContain("skill.view");
  fireEvent.click(within(groups[0]!).getByRole("radio", { name: "Ask" }));
  await waitFor(() =>
    expect(api.setPermissions).toHaveBeenCalledWith({ tools: { widget: { show: "ask" } } }),
  );
});

it("adds and removes shell patterns immediately", async () => {
  baseMocks();
  let snapshot = await api.permissions();
  api.setPermissions.mockImplementation(async (patch: { exec?: { ask?: string[] } }) => {
    snapshot = {
      ...snapshot,
      exec: { ...snapshot.exec, ...(patch.exec ?? {}) },
    };
    return snapshot;
  });
  useAppStore.setState({
    activeId: "desk",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });
  render(<SettingsScreen />);
  fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
  const input = (await screen.findByLabelText("Ask patterns")) as HTMLInputElement;
  fireEvent.change(input, { target: { value: " git push* " } });
  fireEvent.click(screen.getAllByRole("button", { name: "Add pattern" })[0]!);
  await waitFor(() =>
    expect(api.setPermissions).toHaveBeenCalledWith({ exec: { ask: ["git push*"] } }),
  );
  const remove = await screen.findByRole("button", { name: "Remove git push*" });
  fireEvent.click(remove);
  await waitFor(() =>
    expect(api.setPermissions).toHaveBeenLastCalledWith({ exec: { ask: [] } }),
  );
});

function modelProfileSnapshot(profiles: ModelProfile[]) {
  return profiles.map((profile, index) => ({
    id: profile.id ?? `p_${index}`,
    name: profile.name.trim(),
    primary: { ...profile.primary, contextWindow: profile.primary.contextWindow ?? null },
    fallback: profile.fallback
      ? { ...profile.fallback, contextWindow: profile.fallback.contextWindow ?? null }
      : null,
  }));
}

it("adds, saves and removes model profiles from the unified models section", async () => {
  baseMocks();
  api.setModelProfiles.mockImplementation(async (profiles: ModelProfile[]) =>
    modelProfileSnapshot(profiles),
  );
  useAppStore.setState({
    activeId: "desk",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });
  render(<SettingsScreen />);
  fireEvent.click(screen.getByRole("button", { name: "Models" }));
  const section = (await waitFor(() => {
    const node = document.querySelector("#settings-agent");
    if (!node) throw new Error("missing agent section");
    return node as HTMLElement;
  })) as HTMLElement;
  await within(section).findByRole("button", { name: "Create profile" });
  const defaultRow = section.querySelector(".model-profile-row") as HTMLElement;
  expect(defaultRow.querySelector(".model-profile-badge")?.textContent).toBe("Default");
  expect(within(defaultRow).getByRole("button", { name: /OpenCode Go \/ main\/model/ })).toBeTruthy();
  expect(within(section).queryByRole("button", { name: "Remove Default" })).toBeNull();
  // The levels are the ones the provider publishes for the model.
  const levels = within(defaultRow).getByLabelText("Reasoning");
  expect(within(levels).getAllByRole("option").map((option) => option.textContent)).toEqual(["Default", "Low", "Maximum"]);
  fireEvent.click(within(section).getByRole("button", { name: "Create profile" }));
  const added = section.querySelectorAll(".model-profile-row")[1] as HTMLElement;
  fireEvent.change(within(added).getByLabelText("Name"), { target: { value: "deep" } });
  const primary = within(added).getByRole("group", { name: "Main model" });
  fireEvent.change(within(primary).getByLabelText("Provider"), { target: { value: "openai" } });
  fireEvent.click(within(primary).getByRole("button", { name: /Choose a model/ }));
  fireEvent.click(within(primary).getByRole("option", { name: "gpt-5" }));
  fireEvent.change(within(primary).getByLabelText("Reasoning"), { target: { value: "high" } });
  fireEvent.click(within(added).getByRole("button", { name: "Add fallback" }));
  const fallback = within(added).getByRole("group", { name: "Fallback model" });
  fireEvent.change(within(fallback).getByLabelText("Provider"), { target: { value: "openai" } });
  fireEvent.click(within(fallback).getByRole("button", { name: /Choose a model/ }));
  expect(within(fallback).queryByRole("option", { name: "gpt-5" })).toBeNull();
  fireEvent.click(within(fallback).getByRole("option", { name: "gpt-5-mini" }));
  expect(within(section).getByText("Unsaved changes")).toBeTruthy();
  expect(document.querySelector(".settings-nav-item.is-active .settings-pending")).toBeTruthy();
  fireEvent.click(within(section).getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(api.setModelProfiles).toHaveBeenCalledWith([
      {
        id: "default",
        name: "Default",
        primary: { provider: "oc-go", model: "main/model", reasoning: "provider-default", contextWindow: 64000 },
        fallback: null,
      },
      {
        name: "deep",
        primary: { provider: "openai", model: "gpt-5", reasoning: "high", contextWindow: null },
        fallback: {
          provider: "openai",
          model: "gpt-5-mini",
          reasoning: "provider-default",
          contextWindow: null,
        },
      },
    ]),
  );
  await waitFor(() =>
    expect(
      (within(section).getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
    ).toBe(true),
  );
  fireEvent.click(await within(section).findByRole("button", { name: "Remove deep" }));
  fireEvent.click(within(section).getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(api.setModelProfiles).toHaveBeenLastCalledWith([
      {
        id: "default",
        name: "Default",
        primary: { provider: "oc-go", model: "main/model", reasoning: "provider-default", contextWindow: 64000 },
        fallback: null,
      },
    ]),
  );
});

it("shows the server error when a model profile is in use", async () => {
  baseMocks();
  api.modelProfiles.mockResolvedValue([
    defaultProfile,
    {
      id: "p_deep",
      name: "deep",
      primary: { provider: "openai", model: "gpt-5", reasoning: "provider-default", contextWindow: null },
      fallback: null,
    },
  ]);
  api.setModelProfiles.mockRejectedValue(
    new ApiError(400, 'model profile "deep" is in use by a session or routine'),
  );
  useAppStore.setState({
    activeId: "desk",
    instances: [
      { id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 },
    ],
  });
  render(<SettingsScreen />);
  fireEvent.click(screen.getByRole("button", { name: "Models" }));
  const section = (await waitFor(() => {
    const node = document.querySelector("#settings-agent");
    if (!node) throw new Error("missing agent section");
    return node as HTMLElement;
  })) as HTMLElement;
  fireEvent.click(await within(section).findByRole("button", { name: "Remove deep" }));
  fireEvent.click(within(section).getByRole("button", { name: "Save changes" }));
  expect(
    await within(section).findByText('model profile "deep" is in use by a session or routine'),
  ).toBeTruthy();
});
