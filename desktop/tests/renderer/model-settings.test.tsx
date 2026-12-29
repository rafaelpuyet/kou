// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../src/renderer/src/api/client";
import type { ModelProvider } from "../../src/renderer/src/api/models";
import { ModelsSection } from "../../src/renderer/src/components/screens/ModelsSection";
import { useAppStore } from "../../src/renderer/src/store/app";

const api = vi.hoisted(() => ({
  models: vi.fn(),
  modelProfiles: vi.fn(),
  setModelProfiles: vi.fn(),
  decisionModel: vi.fn(),
  setDecisionModel: vi.fn(),
  addCustomModel: vi.fn(),
  removeCustomModel: vi.fn(),
  removeProvider: vi.fn(),
  providerModels: vi.fn(),
  connectors: vi.fn(),
  clients: vi.fn(),
  setClient: vi.fn(),
}));
vi.mock("../../src/renderer/src/session/manager", () => ({ apiFor: async () => api }));

const host = { addProvider: vi.fn(), forgetProvider: vi.fn() };
const model = (id: string, extra = {}) => ({ id, context: null, images: false, reasoning: null, ...extra });
let providers: ModelProvider[];

const target = (provider: string, name: string) => ({
  provider, model: name, reasoning: "provider-default", contextWindow: null,
});

beforeEach(() => {
  providers = [
    { name: "codex", baseURL: "", origin: "account", models: [model("codex/gpt-a"), model("codex/gpt-b")] },
    { name: "custom-studio", label: "Studio", baseURL: "", origin: "key", models: [model("custom-studio/own", { custom: true })] },
  ];
  api.models.mockImplementation(async () => ({ providers: [...providers], levels: [], currentModel: "", currentReasoning: "" }));
  api.modelProfiles.mockResolvedValue([
    { id: "default", name: "Daily", primary: target("codex", "gpt-a"), fallback: target("custom-studio", "own") },
  ]);
  api.setModelProfiles.mockImplementation(async (profiles) => profiles);
  api.decisionModel.mockResolvedValue({ provider: "", model: "" });
  api.setDecisionModel.mockImplementation(async (next) => next);
  api.connectors.mockResolvedValue([]);
  api.clients.mockResolvedValue([]);
  vi.stubGlobal("kou", { host });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  useAppStore.setState(useAppStore.getInitialState());
});

const show = (local = true, onDirtyChange = vi.fn()) => {
  render(<ModelsSection activeId="desk" local={local} onDirtyChange={onDirtyChange} />);
  return onDirtyChange;
};
const openProvider = async (name: RegExp) => {
  fireEvent.click(await screen.findByRole("tab", { name: "Providers" }));
  fireEvent.click(await screen.findByRole("button", { name }));
};

it("opens on profiles, or on providers when there are none, and keeps unsaved edits between both", async () => {
  const dirty = show();
  fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Every day" } });
  await waitFor(() => expect(dirty).toHaveBeenLastCalledWith(true));
  const profiles = screen.getByRole("tab", { name: "Profiles" });
  expect(profiles.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(profiles, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Providers" }));
  expect(screen.getByRole("button", { name: /Codex.*Synced account · 2 models/ })).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Every day");
  expect(dirty).toHaveBeenLastCalledWith(true);
  cleanup();

  providers = [];
  show();
  await waitFor(() => expect(screen.getByRole("tab", { name: "Providers" }).getAttribute("aria-selected")).toBe("true"));
});

it("adds and removes a model by hand inside its provider", async () => {
  show();
  await openProvider(/Studio/);
  expect(screen.getByText("Added by you")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
  fireEvent.change(screen.getByLabelText("Add a model"), { target: { value: "new-one" } });
  providers[1]?.models.push(model("custom-studio/new-one", { custom: true }));
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(await screen.findByText("new-one")).toBeTruthy();
  expect(api.addCustomModel).toHaveBeenCalledWith("custom-studio", "new-one");
  fireEvent.click(screen.getByRole("button", { name: "Remove own" }));
  await waitFor(() => expect(api.removeCustomModel).toHaveBeenCalledWith("custom-studio", "own"));
});

it.each([
  ["an account", /Codex/, "Unlink", "codex", /stop answering.*Daily/, true],
  ["a key", /Studio/, "Remove", "custom-studio", /without a fallback.*Daily/, false],
])("says which profiles lose their model before removing %s", async (_case, name, action, id, warning, onServer) => {
  show();
  await openProvider(name);
  fireEvent.click(screen.getByRole("button", { name: action }));
  const confirm = await screen.findByRole("group");
  expect(within(confirm).getByText(warning)).toBeTruthy();
  expect(host.forgetProvider).not.toHaveBeenCalled();
  providers = providers.filter((provider) => provider.name !== id);
  fireEvent.click(within(confirm).getByRole("button", { name: action }));
  await waitFor(() => expect(screen.queryByRole("button", { name })).toBeNull());
  expect(await screen.findByRole("button", { name: "Add provider" })).toBeTruthy();
  expect(host.forgetProvider).toHaveBeenCalledWith(id);
  expect(api.removeProvider).toHaveBeenCalledTimes(onServer ? 1 : 0);
});

it("adds a provider by key without asking for a model, even when its models cannot be read", async () => {
  api.providerModels.mockRejectedValue(new ApiError(502, "no"));
  host.addProvider.mockImplementation(async () => {
    providers.push({ name: "custom-lab", label: "Lab", baseURL: "", origin: "key", models: [] });
    return "custom-lab";
  });
  show();
  await openProvider(/Add provider/);
  fireEvent.click(await screen.findByRole("radio", { name: /Another provider/ }));
  fireEvent.change(document.querySelector("#provider-name")!, { target: { value: "Lab" } });
  fireEvent.change(document.querySelector("#provider-address")!, { target: { value: "http://192.0.2.7:9000/v1" } });
  expect(screen.getByText("The key travels unencrypted to this address.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save anyway" }));
  expect(await screen.findByRole("heading", { name: "Lab" })).toBeTruthy();
  expect(host.addProvider).toHaveBeenCalledWith({
    kind: "openai-compatible", name: "Lab", baseUrl: "http://192.0.2.7:9000/v1", apiKey: "",
  });
});

it("leaves accounts and keys to the computer where Kou runs when the instance is remote", async () => {
  show(false);
  await openProvider(/Studio/);
  expect(screen.getByText("Its key is saved on the computer where Kou runs. Remove it there.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Providers" }));
  fireEvent.click(await screen.findByRole("button", { name: /Codex/ }));
  fireEvent.click(screen.getByRole("button", { name: "Unlink" }));
  fireEvent.click(within(await screen.findByRole("group")).getByRole("button", { name: "Unlink" }));
  await waitFor(() => expect(api.removeProvider).toHaveBeenCalledWith("codex"));
  expect(host.forgetProvider).not.toHaveBeenCalled();
  expect(await screen.findByText("Accounts and keys are added on the computer where Kou runs.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add provider" })).toBeNull();
});

it("limits each model to its provider and offers to add the one it does not list", async () => {
  show();
  const primary = await screen.findByRole("group", { name: "Main model" });
  fireEvent.click(within(primary).getByRole("button", { name: /gpt-a/ }));
  expect(screen.getAllByRole("option", { name: /gpt|own/ }).map((option) => option.textContent)).toEqual(["gpt-a", "gpt-b"]);

  fireEvent.change(within(primary).getByLabelText("Provider"), { target: { value: "custom-studio" } });
  expect(screen.getByText("Choose the main model.")).toBeTruthy();
  fireEvent.click(within(primary).getByRole("button", { name: /Choose a model/ }));
  fireEvent.change(screen.getByLabelText("Search or type a model"), { target: { value: "hidden-one" } });
  fireEvent.click(screen.getByRole("option", { name: "Add “hidden-one” to Studio" }));
  await waitFor(() => expect(api.addCustomModel).toHaveBeenCalledWith("custom-studio", "hidden-one"));
  const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.setModelProfiles.mock.calls[0]?.[0][0]).toMatchObject({
      primary: { provider: "custom-studio", model: "hidden-one" },
    }),
  );
});

it("shows a profile whose provider is gone and lets another one take its place", async () => {
  providers = providers.filter((provider) => provider.name !== "codex");
  show();
  expect(await screen.findByText("Codex is no longer linked. Choose another provider.")).toBeTruthy();
  const primary = screen.getByRole("group", { name: "Main model" });
  fireEvent.change(within(primary).getByLabelText("Provider"), { target: { value: "custom-studio" } });
  expect(screen.queryByText(/no longer linked/)).toBeNull();
});

it("saves the decision model with the same button as the profiles", async () => {
  providers.push({ name: "opencode-zen", baseURL: "", origin: "account", models: [], decisionModels: ["decider-free"] });
  show();
  fireEvent.click(await screen.findByText("Advanced"));
  const decision = screen.getByRole("group", { name: "Decision model" });
  await within(decision).findByRole("option", { name: /Zen/ });
  fireEvent.change(within(decision).getByLabelText("Provider"), { target: { value: "opencode-zen" } });
  fireEvent.click(within(decision).getByRole("button", { name: /Choose a model/ }));
  fireEvent.click(screen.getByRole("option", { name: /decider-free/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.setDecisionModel).toHaveBeenCalledWith({ provider: "opencode-zen", model: "decider-free" }));
  expect(api.setModelProfiles).not.toHaveBeenCalled();
});

it("uses the person's plan through the official app, with routines apart, and stops using it", async () => {
  const plan = { id: "claude", installed: true, signedIn: true, enabled: false, routines: false };
  api.clients.mockResolvedValue([plan, { ...plan, id: "chatgpt", signedIn: false }]);
  api.setClient.mockImplementation(async (_id, next) => {
    Object.assign(plan, next);
    providers = providers.filter((provider) => provider.name !== "claude");
    if (plan.enabled) providers.push({ name: "claude", baseURL: "", origin: "config", models: [model("claude/example")] });
    return { ...plan };
  });
  show();
  await openProvider(/Add provider/);
  expect(await screen.findByText("Sign in to Codex on the computer where Kou runs")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /ChatGPT/ })).toBeNull();

  api.setClient.mockRejectedValueOnce(new ApiError(400, "signed_out"));
  for (const failed of [true, false]) {
    fireEvent.click(screen.getByRole("button", { name: "Use Your Claude plan" }));
    const notice = screen.getByRole("group", { name: "Your Claude plan" });
    expect(within(notice).getByText(/may restrict/)).toBeTruthy();
    fireEvent.click(within(notice).getByRole("button", { name: "Use" }));
    if (failed) expect((await screen.findByRole("alert")).textContent).toContain("Sign in to Claude Code");
  }

  expect(await screen.findByRole("heading", { name: "Your Claude plan" })).toBeTruthy();
  fireEvent.click(screen.getByRole("switch", { name: "Use in routines" }));
  await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(screen.getByRole("button", { name: "Stop using" }));
  fireEvent.click(within(await screen.findByRole("group")).getByRole("button", { name: "Stop using" }));
  expect(await screen.findByRole("button", { name: "Add provider" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Claude/ })).toBeNull();
  expect(api.setClient.mock.calls.at(-1)).toEqual(["claude", { enabled: false }]);
  expect(api.removeProvider).not.toHaveBeenCalled();
});

it("warns before using the Google plan and never offers it to routines", async () => {
  const plan = { id: "antigravity", installed: true, signedIn: true, enabled: false, routines: false };
  api.clients.mockResolvedValue([plan]);
  api.setClient.mockImplementation(async (_id, next) => {
    Object.assign(plan, next);
    providers.push({ name: "antigravity", baseURL: "", origin: "config", models: [model("antigravity/example")] });
    return { ...plan };
  });
  show();
  await openProvider(/Add provider/);
  const use = { name: "Use Your Google plan" };
  fireEvent.click(await screen.findByRole("button", use));
  const notice = screen.getByRole("group", { name: "Your Google plan" });
  expect(within(notice).getByText(/may suspend/)).toBeTruthy();
  fireEvent.click(within(notice).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", use)));
  expect(api.setClient).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", use));
  fireEvent.click(within(screen.getByRole("group")).getByRole("button", { name: "Use" }));
  expect(await screen.findByRole("heading", { name: "Your Google plan" })).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "Use in routines" })).toBeNull();
});
