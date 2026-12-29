// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerSettings, UsageSnapshot } from "../../src/renderer/src/api/models";
import { UsageSettings } from "../../src/renderer/src/components/screens/UsageSettings";
import { useAppStore } from "../../src/renderer/src/store/app";

const api = vi.hoisted(() => ({
  settings: vi.fn(),
  setSettings: vi.fn(),
  usage: vi.fn(),
  planLimits: vi.fn(),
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

function usageSnapshot(overrides: Partial<UsageSnapshot> = {}): UsageSnapshot {
  const totals = {
    requests: 3,
    ok: 2,
    failed: 1,
    inputTokens: 1200,
    outputTokens: 340,
    cacheReadTokens: 50,
    cacheWriteTokens: 10,
  };
  return {
    from: "2026-02-01",
    to: "2026-02-07",
    totals,
    byDay: [
      { day: "2026-02-01", ...totals, requests: 2, inputTokens: 1000 },
      { day: "2026-02-02", ...totals, requests: 1, inputTokens: 200, outputTokens: 40 },
    ],
    byProviderModel: [{ provider: "acme", model: "m1", ...totals }],
    byRoutine: [{ name: "daily", ...totals, requests: 1 }],
    bySession: [{ sessionId: "s1", name: "Work", ...totals, requests: 2 }],
    byOrigin: [{ origin: "chat", ...totals, requests: 2 }],
    ...overrides,
  };
}

function Harness({ telemetryEnabled = true }: { telemetryEnabled?: boolean }) {
  const [settings, setSettings] = useState<ServerSettings>(
    serverSettings({ telemetry: { enabled: telemetryEnabled } }),
  );
  return (
    <UsageSettings
      activeId="desk"
      telemetryEnabled={settings.telemetry.enabled}
      onTelemetryUpdated={setSettings}
    />
  );
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  api.usage.mockResolvedValue(null);
  api.planLimits.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  api.settings.mockReset();
  api.setSettings.mockReset();
  api.usage.mockReset();
  vi.unstubAllGlobals();
});

describe("usage settings panel", () => {
  it("renders totals, daily bars, breakdowns and reloads the period with the right days", async () => {
    api.usage.mockResolvedValue(usageSnapshot());
    render(<Harness />);
    await screen.findByText("m1");
    expect(screen.getByText("1.54K tokens")).toBeTruthy();
    expect(screen.getByText("New input", { selector: "dt" }).closest("div")?.textContent).toContain("1.14K, 74%");
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    expect(screen.getByRole("row", { name: /Work/ }).textContent).toContain("1 failed");
    fireEvent.click(screen.getByRole("button", { name: "Routines" }));
    expect(screen.getByRole("row", { name: /daily/ })).toBeTruthy();
    expect(screen.getAllByRole("listitem").length).toBe(2);
    expect(api.usage).toHaveBeenCalledWith(7);

    fireEvent.click(screen.getByText("30 days"));
    await waitFor(() => expect(api.usage).toHaveBeenCalledWith(30));
    fireEvent.click(screen.getByLabelText("All"));
    await waitFor(() => expect(api.usage).toHaveBeenCalledWith(0));
  });

  it("shows what is left of each plan and when it starts again, before the rest", async () => {
    api.planLimits.mockResolvedValue([
      { id: "claude", plan: "pro", windows: [
        { minutes: 300, name: null, usedPercent: 42, resetsAt: Date.now() + 60_000 },
        { minutes: 10080, name: "Opus", usedPercent: 100, resetsAt: null },
      ] },
      { id: "chatgpt", plan: null, windows: null },
    ]);
    render(<Harness />);
    const hours = await screen.findByRole("meter", { name: "5 hours" });
    expect(hours.getAttribute("value")).toBe("42");
    expect(hours.closest("li")?.textContent).toMatch(/42% used.*Resets: To/);
    expect(screen.getByRole("meter", { name: "Week, Opus" }).closest("li")?.textContent).toContain("Used up");
    expect(screen.getByText(/could not say how much is left/)).toBeTruthy();
    expect(hours.compareDocumentPosition(screen.getByText("What Kou has used")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens with the change against the period before, only when the record covers it", async () => {
    const base = usageSnapshot();
    const history = [{ day: "2026-01-25", ...base.totals, inputTokens: 1000, outputTokens: 0 }, ...base.byDay];
    api.usage.mockImplementation(async (days: number) => (days === 0 ? usageSnapshot({ from: null, byDay: history }) : base));
    const { unmount } = render(<Harness />);
    expect(await screen.findByText("You used 54% more than the 7 days before")).toBeTruthy();
    expect(screen.getByText(/“Work” is the session that used the most: 100%/)).toBeTruthy();
    unmount();

    api.usage.mockImplementation(async (days: number) => (days === 0 ? usageSnapshot({ from: null }) : base));
    render(<Harness />);
    expect(await screen.findByText("Kou turned to its models 3 times")).toBeTruthy();
  });

  it("opens a model with the sessions that used it, unless the server does not cross them", async () => {
    const base = usageSnapshot();
    const session = { sessionId: "s1", name: "Work", provider: "acme", model: "m1" };
    api.usage.mockResolvedValueOnce(usageSnapshot({
      bySessionModel: [{ ...base.totals, ...session }, { ...base.totals, ...session, name: "Trips", sessionId: "s2", model: "m2" }],
    }));
    const { unmount } = render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "m1" }));
    expect(screen.getByRole("row", { name: /Work/ })).toBeTruthy();
    expect(screen.queryByRole("row", { name: /Trips/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All usage" }));
    expect(screen.getByRole("button", { name: "m1" })).toBeTruthy();
    unmount();

    api.usage.mockResolvedValueOnce(base);
    render(<Harness />);
    await screen.findByText("m1");
    expect(screen.queryByRole("button", { name: "m1" })).toBeNull();
  });

  it("shows the empty state and an error with retry", async () => {
    api.usage.mockResolvedValueOnce(
      usageSnapshot({
        totals: {
          requests: 0,
          ok: 0,
          failed: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        byDay: [],
        byProviderModel: [],
        byRoutine: [],
        bySession: [],
        byOrigin: [],
      }),
    );
    const { unmount } = render(<Harness />);
    await screen.findByText("No usage recorded in this period yet.");
    unmount();
    api.usage.mockRejectedValueOnce(new Error("offline"));
    render(<Harness />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByText("Could not load usage")).toBeTruthy();
    api.usage.mockResolvedValueOnce(usageSnapshot());
    fireEvent.click(retry);
    await screen.findByText("m1");
  });

  it("saves and reverts the telemetry toggle", async () => {
    api.usage.mockResolvedValue(usageSnapshot());
    api.setSettings.mockResolvedValueOnce(serverSettings({ telemetry: { enabled: false } }));
    const { unmount } = render(<Harness telemetryEnabled />);
    await screen.findByText("m1");
    expect(screen.getByText(/never your conversations/)).toBeTruthy();
    const toggle = screen.getByRole("switch", { name: "Help improve Kou" });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.setSettings).toHaveBeenCalledWith({ telemetry: { enabled: false } }),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    unmount();

    api.setSettings.mockRejectedValueOnce(new Error("denied"));
    render(<Harness telemetryEnabled />);
    await screen.findByText("m1");
    const second = screen.getByRole("switch", { name: "Help improve Kou" });
    fireEvent.click(second);
    await waitFor(() => expect(second.getAttribute("aria-checked")).toBe("true"));
    expect(
      useAppStore
        .getState()
        .toasts.some((item) => item.message === "Could not save the telemetry setting."),
    ).toBe(true);
  });

  it("shows the offline state when there is no active profile", () => {
    render(
      <UsageSettings activeId={null} telemetryEnabled={true} onTelemetryUpdated={() => {}} />,
    );
    expect(
      screen.getByText("Usage is not available while this instance is offline."),
    ).toBeTruthy();
    expect(useAppStore.getState().toasts.length).toBe(0);
  });
});
