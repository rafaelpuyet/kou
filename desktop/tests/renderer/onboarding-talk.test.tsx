// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OnboardingScreen } from "../../src/renderer/src/screens/OnboardingScreen";
import { useAppStore } from "../../src/renderer/src/store/app";

const { openSessionById } = vi.hoisted(() => ({ openSessionById: vi.fn(async () => undefined) }));
vi.mock("../../src/renderer/src/session/manager", async (original) => ({ ...(await original<object>()), openSessionById }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const said = (role: string, text: string) => ({ role, text, at: `2026-01-01T00:00:00.${role}.${text}` });
const shop = { name: "Shop", context: "Orders and payments" };

/** A server that keeps the first run, as the contract describes it. */
function server() {
  const state = {
    step: "model",
    model: null as { provider: string; model: string } | null,
    downloads: ["tts", "stt"].map((id) => ({ id, state: "ready", progress: 1 })),
    messages: [] as ReturnType<typeof said>[],
    proposal: null as { reason: string; sessions: typeof shop[] } | null,
    busy: false,
  };
  const replies: Array<() => Response> = [];
  const probes: string[] = [];
  const spoken: string[] = [];
  const finished: unknown[] = [];
  const answer = (text: string) => {
    state.messages.push(said("user", text), said("assistant", "I would start with one session."));
    state.proposal = { reason: "One topic", sessions: [shop] };
  };
  let sends = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    switch (path) {
      case "/setup":
        return json(state);
      case "/setup/message": {
        sends += 1;
        const reply = replies.shift();
        if (reply) return reply();
        answer(body.text);
        return json(state);
      }
      case "/setup/finish":
        finished.push(body);
        return json({ state: { ...state, step: "done" }, sessions: [{ id: "s-1", name: "Shop", default: true }] });
      case "/providers/probe":
        probes.push(body.model);
        return json(body.model.endsWith("broken") ? { ok: false, model: body.model, ms: 1, error: "no credit" } : { ok: true, model: body.model, ms: 1 });
      case "/voice/test":
        spoken.push(body.text);
        return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/wav" } });
      case "/pair":
        return json({ token: "device-token", name: "kou" });
      case "/connectors":
        return json({ connectors: [{ id: "opencode", label: "OpenCode", reads: [], found: true, sources: [{ id: "opencode:main", label: "Main", kind: "key", status: "ready", provider: "opencode" }] }] });
      case "/connectors/import":
        return json({ provider: "opencode", models: [], test: { ok: true, model: "", ms: 5 } });
      case "/models":
        return json({ providers: [{ name: "opencode", baseURL: "", models: [{ id: "opencode/broken" }, { id: "opencode/good" }] }], levels: [], current: { model: "" } });
      case "/health":
        return json({ ok: true });
      default:
        return json({});
    }
  }));
  return { answer, finished, probes, replies, sends: () => sends, spoken, state };
}

const add = vi.fn(async (input) => ({ id: "inst-1", ...input, createdAt: 1 }));

function desktop(kou: ReturnType<typeof server>, config: object = {}) {
  let saved = config as { model?: string };
  const running = { state: "running", enabled: true, localUrl: "http://127.0.0.1:9", error: null };
  vi.stubGlobal("kou", {
    deviceKey: { publicKey: async () => "public-key" },
    instances: { add, list: async () => ({ instances: [], activeId: null }) },
    host: {
      config: async () => saved,
      start: async () => running,
      status: async () => running,
      waitForPairCode: async () => "ABCD",
      saveConfig: async (next: { provider: string; model: string }) => {
        saved = next;
        kou.state.step = "sessions";
        kou.state.model = { provider: next.provider, model: next.model };
      },
    },
  });
}

beforeEach(() => {
  add.mockClear();
  openSessionById.mockClear();
  localStorage.clear();
  vi.stubGlobal("Audio", class { src = ""; play = async () => undefined; pause = () => undefined; });
  URL.createObjectURL = () => "blob:voice";
  URL.revokeObjectURL = () => undefined;
  useAppStore.setState({ onboardingTarget: "local", screen: "onboarding", instances: [], activeId: null, setPrefs: async () => undefined } as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function write(text: string) {
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.submit(box.closest("form")!);
}

it("tests the model, talks and opens the first session the person accepted", async () => {
  const kou = server();
  desktop(kou);
  render(<OnboardingScreen />);
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  fireEvent.click(await screen.findByRole("button", { name: "Test this model" }));
  expect(await screen.findByText("no credit", { exact: false })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Choose another model" }));
  await screen.findByRole("button", { name: "Test this model" });
  fireEvent.click(document.querySelector<HTMLButtonElement>("button.picker-trigger")!);
  fireEvent.click(await screen.findByRole("option", { name: /good/ }));
  fireEvent.click(screen.getByRole("button", { name: "Test this model" }));
  await screen.findByText("The model is working");
  expect(kou.probes).toEqual(["opencode/broken", "opencode/good"]);
  await waitFor(() => expect(kou.spoken.some((line) => line.startsWith("Now I can understand you"))).toBe(true));

  kou.replies.push(() => json({ error: "provider down", code: "server", retryable: true, actions: [] }, 502));
  write("I run a shop");
  fireEvent.click(await screen.findByRole("button", { name: "Send again" }));
  expect(await screen.findByText("Orders and payments")).toBeTruthy();
  expect(screen.getAllByText("I run a shop")).toHaveLength(1);
  await waitFor(() => expect(kou.spoken).toContain("I would start with one session."));

  fireEvent.click(screen.getByRole("button", { name: "Mute" }));
  fireEvent.click(screen.getByRole("button", { name: "Create Shop" }));
  await waitFor(() => expect(openSessionById).toHaveBeenCalledWith("inst-1", "s-1"));
  expect(kou.finished).toEqual([{ sessions: [shop] }]);
  cleanup();

  // The choice to keep quiet lasts, and the next start goes on in the conversation.
  const before = kou.spoken.length;
  render(<OnboardingScreen />);
  expect(await screen.findByText("Picking up where we left off")).toBeTruthy();
  expect(screen.getByText("I run a shop")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Turn on the voice" })).toBeTruthy();
  expect(kou.spoken).toHaveLength(before);
});

it("does not repeat a message whose connection was cut, and can go on without a model", async () => {
  const kou = server();
  kou.state.step = "sessions";
  kou.state.model = { provider: "opencode", model: "opencode/good" };
  desktop(kou, { provider: "opencode", model: "opencode/good" });
  render(<OnboardingScreen />);
  await screen.findByText("The model is working");
  kou.replies.push(() => {
    kou.answer("I run a shop");
    throw new TypeError("network");
  });
  write("I run a shop");
  expect(await screen.findByRole("button", { name: "Create Shop" })).toBeTruthy();
  expect(kou.sends()).toBe(1);
  cleanup();

  kou.state.messages = [];
  kou.state.model = { provider: "opencode", model: "opencode/broken" };
  render(<OnboardingScreen />);
  fireEvent.click(await screen.findByRole("button", { name: "Continue without a model" }));
  fireEvent.click(await screen.findByRole("button", { name: /Work or business/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
  expect(kou.finished).toEqual([{ sessions: [{ name: "Work" }] }]);
});
