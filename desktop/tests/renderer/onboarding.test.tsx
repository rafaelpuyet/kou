// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OnboardingScreen } from "../../src/renderer/src/screens/OnboardingScreen";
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
  fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "ABCD" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));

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
