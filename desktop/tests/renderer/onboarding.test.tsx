// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OnboardingScreen } from "../../src/renderer/src/screens/OnboardingScreen";
import { KouApi } from "../../src/renderer/src/api/client";
import { useAppStore } from "../../src/renderer/src/store/app";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  useAppStore.setState({
    onboardingTarget: "remote",
    screen: "onboarding",
    instances: [],
    activeId: null,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("names the profile and first session and renames the profile on the server", async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith("/health")) return jsonResponse({ ok: true });
    if (url.endsWith("/pair")) return jsonResponse({ token: "device-token", name: "kou" });
    if (url.endsWith("/instance/name")) return jsonResponse({ name: body.name });
    if (url.endsWith("/sessions/rename")) {
      return jsonResponse({ session: { id: "s-1", name: body.name, default: true } });
    }
    if (url.endsWith("/sessions")) {
      return jsonResponse({
        sessions: [
          {
            id: "s-1",
            name: "Kou",
            default: true,
            createdAt: "2026-01-01T00:00:00.000Z",
            lastAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const add = vi.fn(async (input) => ({ id: "inst-1", ...input, createdAt: 1 }));
  const list = vi.fn(async () => ({
    instances: [
      {
        id: "inst-1",
        name: "Casa",
        baseUrl: "http://127.0.0.1:8788",
        mode: "remote",
        createdAt: 1,
      },
    ],
    activeId: "inst-1",
  }));
  vi.stubGlobal("kou", {
    deviceKey: { publicKey: async () => "public-key" },
    instances: { add, list },
  });

  render(<OnboardingScreen />);
  fireEvent.change(screen.getByLabelText("Address"), {
    target: { value: "http://127.0.0.1:8788" },
  });
  fireEvent.change(screen.getByLabelText("Code"), { target: { value: "ABCD" } });
  fireEvent.click(screen.getByRole("button", { name: "Link" }));

  const profileInput = (await screen.findByLabelText("Instance name")) as HTMLInputElement;
  expect(profileInput.value).toBe("kou");
  const sessionInput = screen.getByLabelText("Session name") as HTMLInputElement;
  expect(sessionInput.value).toBe("Kou");
  fireEvent.change(profileInput, { target: { value: "Casa" } });
  fireEvent.change(sessionInput, { target: { value: "Viajes" } });
  fireEvent.click(screen.getByRole("button", { name: "Start" }));

  await waitFor(() =>
    expect(add).toHaveBeenCalledWith({
      name: "Casa",
      baseUrl: "http://127.0.0.1:8788",
      mode: "remote",
      token: "device-token",
    }),
  );
  expect(calls).toContainEqual({
    url: "http://127.0.0.1:8788/instance/name",
    method: "POST",
    body: { name: "Casa" },
  });
  expect(calls).toContainEqual({
    url: "http://127.0.0.1:8788/sessions/rename",
    method: "POST",
    body: { id: "s-1", name: "Viajes" },
  });
});

it("links a provider whose models do not answer, by hand or from an account of this computer", async () => {
  const saved: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/connectors?")) {
      return jsonResponse({ connectors: [{ id: "opencode", label: "OpenCode", reads: [], found: true, sources: [{ id: "opencode:main", label: "Main", kind: "key", status: "ready", provider: "opencode" }] }] });
    }
    if (url.endsWith("/connectors/import")) return jsonResponse({ provider: "opencode", models: [], test: { ok: false, model: "", ms: 5, error: "test_failed" } });
    if (url.endsWith("/providers/models")) return jsonResponse({ error: "quota" }, 429);
    if (url.endsWith("/models")) return jsonResponse({ providers: [], levels: [], current: { model: "" } });
    if (url.endsWith("/model-profiles")) saved.push(String(init?.method));
    return jsonResponse({});
  }));
  const switchProvider = vi.fn(async (next: { provider: string; model: string }) => next);
  vi.stubGlobal("kou", { host: { switchProvider } });
  const finish = vi.fn();
  const setup = { api: new KouApi({ baseUrl: "http://127.0.0.1:9", token: "t" }), current: { provider: "", model: "", baseUrl: "" }, saved: [], finish };

  const manual = render(<OnboardingScreen setup={setup} />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up a provider manually" }));
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "key" } });
  fireEvent.click(screen.getByRole("button", { name: "Save and use" }));
  await waitFor(() => expect(finish).toHaveBeenCalledWith(true));
  expect(switchProvider.mock.calls[0]?.[0]).toMatchObject({ provider: "oc-go", model: "" });
  manual.unmount();

  render(<OnboardingScreen setup={setup} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(await screen.findByText("Linked, but its model list did not load.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save and use" }));
  await waitFor(() => expect(switchProvider).toHaveBeenCalledTimes(2));
  expect(switchProvider.mock.calls[1]?.[0]).toMatchObject({ provider: "opencode", sources: ["opencode:main"] });
  expect(saved).toEqual([]);
});

it("links OpenCode once, offers Go and Zen and never preselects the one that charges per use", async () => {
  const imported: string[] = [];
  const renamed: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/pair")) return jsonResponse({ token: "device-token", name: "kou" });
    if (url.includes("/connectors?")) {
      return jsonResponse({ connectors: [{ id: "opencode", label: "OpenCode", reads: [], found: true, sources: [{ id: "opencode:opencode", label: "OpenCode", kind: "key", status: "ready", provider: "opencode" }] }] });
    }
    if (url.endsWith("/connectors/import")) {
      imported.push(String((JSON.parse(String(init?.body)) as { source: string }).source));
      return jsonResponse({ provider: "opencode", models: [], test: { ok: true, model: "", ms: 5 } });
    }
    if (url.endsWith("/models")) {
      return jsonResponse({ providers: ["opencode-zen", "opencode"].map((name) => ({ name, baseURL: "", models: [{ id: `${name}/a-model` }, ...(name === "opencode-zen" ? [{ id: `${name}/pickle`, free: true }] : [])] })), levels: [], current: { model: "" } });
    }
    if (url.endsWith("/sessions")) return jsonResponse({ sessions: [{ id: "s-1", name: "Kou", default: true, createdAt: "2026-01-01T00:00:00.000Z", lastAt: "2026-01-01T00:00:00.000Z" }] });
    if (url.endsWith("/sessions/rename")) renamed.push((JSON.parse(String(init?.body)) as { name: string }).name);
    return jsonResponse({ session: { id: "s-1", name: "Work", default: true } });
  }));
  const running = { state: "running", enabled: true, localUrl: "http://127.0.0.1:9", error: null };
  let config = {};
  const add = vi.fn(async (input) => ({ id: "inst-1", ...input, createdAt: 1 }));
  const saveConfig = vi.fn(async (next: { provider: string }) => {
    config = next;
  });
  vi.stubGlobal("kou", {
    deviceKey: { publicKey: async () => "public-key" },
    instances: { add, list: async () => ({ instances: [], activeId: null }) },
    host: { config: async () => config, start: async () => running, status: async () => running, waitForPairCode: async () => "ABCD", saveConfig },
  });
  useAppStore.setState({ onboardingTarget: "local", setPrefs: async () => undefined } as never);

  render(<OnboardingScreen />);
  await screen.findByRole("checkbox", { name: /OpenCode.*Go and Zen \(pay per use\)/ });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("Advanced");
  fireEvent.click(document.querySelector<HTMLButtonElement>("button.picker-trigger")!);
  const options = () => screen.getAllByRole("option").map((option) => option.textContent);
  expect(await screen.findByText("OpenCode")).toBeTruthy();
  expect(screen.getByText("Zen: pay per use, except free ones")).toBeTruthy();
  expect(options()).toEqual(["a-modelGo", "a-modelZen", "pickleZen · Free"]);
  fireEvent.change(screen.getByLabelText("Search or type a model"), { target: { value: "zen model" } });
  expect(options()).toEqual(['Use "zen model"', "a-modelZen"]);
  for (const word of ["free", "gratis"]) {
    fireEvent.change(screen.getByLabelText("Search or type a model"), { target: { value: word } });
    expect(options()).toEqual([`Use "${word}"`, "pickleZen · Free"]);
  }
  fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
  await waitFor(() => expect(saveConfig).toHaveBeenCalled());
  expect(imported).toEqual(["opencode:opencode"]);
  expect(saveConfig.mock.calls[0]?.[0]).toMatchObject({ provider: "opencode", model: "opencode/a-model", source: "opencode:opencode" });
  await screen.findByRole("radio", { name: /Work or business/ });
  cleanup();

  // Closed before the end: the next start goes on from the session because the model is already saved.
  render(<OnboardingScreen />);
  fireEvent.click(await screen.findByRole("radio", { name: /Work or business/ }));
  expect((screen.getByLabelText("Session name") as HTMLInputElement).value).toBe("Work");
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
  expect(renamed).toEqual(["Work"]);
  expect(saveConfig).toHaveBeenCalledTimes(1);
});

it("says that Kou could not start here, not that linking failed, when this computer does not answer", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
  const running = { state: "running", enabled: true, localUrl: "http://127.0.0.1:9", error: null };
  vi.stubGlobal("kou", {
    deviceKey: { publicKey: async () => "public-key" },
    host: { config: async () => ({}), start: async () => running, status: async () => running, waitForPairCode: async () => "ABCD" },
  });
  useAppStore.setState({ onboardingTarget: "local", setPrefs: async () => undefined } as never);

  render(<OnboardingScreen />);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Kou could not start on this computer. Try again. If it stays like this, close Kou and open it again.",
  );
});
