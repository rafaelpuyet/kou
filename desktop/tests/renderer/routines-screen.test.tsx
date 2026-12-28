// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scheduleText } from "../../src/renderer/src/components/screens/helpers";
import { translate } from "../../src/renderer/src/i18n";
import { ApiError } from "../../src/renderer/src/api/client";
import { RoutinesScreen } from "../../src/renderer/src/screens/RoutinesScreen";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

const setRoutineProfile = vi.hoisted(() => vi.fn());
const failure = vi.hoisted(() => ({ current: null as Error | null }));
const digest = (modelProfile: string) => ({
  id: "digest-id", name: "Digest", titleCode: "", prompt: "Summarize", schedule: "Friday", next: "",
  paused: false, system: false, sessionId: "s", modelProfile,
});
const target = (model: string) => ({ provider: "example", model, reasoning: "provider-default", contextWindow: null });

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({
    setRoutineProfile,
    modelProfiles: async () => [
      { id: "default", name: "Main", primary: target("big"), fallback: null },
      { id: "p_cheap", name: "Cheap", primary: target("small"), fallback: target("backup") },
    ],
    routines: async () => failure.current ? Promise.reject(failure.current) : [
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
      digest(""),
    ],
  }),
}));

beforeEach(() => {
  failure.current = null;
  useAppStore.setState({
    activeId: "desk",
    instances: [{ id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 }],
    toasts: [],
  });
  useSessionsStore
    .getState()
    .setSessions("desk", [{ id: "s", name: "Viaje", default: true, createdAt: "", lastAt: "" }]);
});

afterEach(cleanup);

it("shows event polling separately from scheduled runs", async () => {
  render(<RoutinesScreen />);
  fireEvent.click(await screen.findByRole("button", { name: /Inbox/ }));
  expect(screen.getByText("Watching")).toBeTruthy();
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

it("gives a routine its own model profile and leaves the others without the choice", async () => {
  setRoutineProfile.mockResolvedValue([digest("p_cheap")]);
  render(<RoutinesScreen />);
  await screen.findByRole("button", { name: /Digest/ });
  const select = (await screen.findByLabelText("Model profile")) as HTMLSelectElement;
  expect(select.selectedOptions[0]?.text).toBe("Same as the session");
  fireEvent.change(select, { target: { value: "p_cheap" } });
  expect(await screen.findByText("example / small · Fallback: example / backup")).toBeTruthy();
  expect(setRoutineProfile).toHaveBeenCalledWith("digest-id", "p_cheap");
});

it("shows the schedules worded by the server in the app language", () => {
  const spanish = (schedule: string) =>
    scheduleText(
      { name: "Any", titleCode: "", system: false, prompt: "", schedule, next: "", paused: false },
      (key, params) => translate("es", key, params),
      "es",
    );
  expect(spanish("hourly at minute 05")).toBe("Cada hora, al minuto 05");
  expect(spanish("every 6 h")).toBe("Cada 6 h");
  expect(spanish("every 30 min")).toBe("Cada 30 min");
  expect(spanish("every day 08:30")).toMatch(/^Todos los días a las 0?8:30/);
  expect(spanish("monday 09:00")).toMatch(/^Lunes a las 0?9:00/);
  expect(spanish("once, 31/10 13:00")).toBe("Una vez");
  expect(spanish("0 8 * * 1-5")).toMatch(/^De lunes a viernes a las 0?8:00/);
  expect(spanish("30 17 * * 0,3")).toMatch(/^Miércoles y domingo a las 17:30/);
  expect(spanish("0 9 1 * *")).toMatch(/^El día 1 de cada mes a las 0?9:00/);
  expect(spanish("0 */4 * * *")).toBe("Cada 4 h");
  expect(spanish("0 8 1 1 *")).toBe("Horario personalizado");
});

it("blames the connection only when that is the cause, and comes back with one retry", async () => {
  failure.current = new ApiError(500, "error 500");
  const view = render(<RoutinesScreen />);
  expect((await screen.findByRole("alert")).textContent).toContain("Kou answered with an error (500)");
  view.unmount();

  failure.current = new TypeError("Failed to fetch");
  useSessionsStore.getState().setStatus("desk", "offline");
  render(<RoutinesScreen />);
  expect(screen.getByRole("alert").textContent).toContain("There is no connection to Kou");
  failure.current = null;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Weather")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
