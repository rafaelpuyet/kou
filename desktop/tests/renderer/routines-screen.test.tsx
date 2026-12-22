// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scheduleText } from "../../src/renderer/src/components/screens/helpers";
import { translate } from "../../src/renderer/src/i18n";
import { RoutinesScreen } from "../../src/renderer/src/screens/RoutinesScreen";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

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
  }),
}));

beforeEach(() => {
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
});
