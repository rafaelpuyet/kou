// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProfileScreen } from "../../src/renderer/src/screens/ProfileScreen";
import { parseHistoryPage } from "../../src/renderer/src/api/models";
import { useAppStore } from "../../src/renderer/src/store/app";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

const modelProfiles = vi.fn();
const setSessionProfile = vi.fn();
const history = vi.fn();
vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({
    modelProfiles,
    setSessionProfile,
    history,
    routines: async () => [],
    todos: async () => [
      { id: "1", title: "Pay", due: "2020-01-01", description: null, sessionId: null },
      { id: "2", title: "Call", due: null, description: null, sessionId: "s" },
      { id: "3", title: "Other", due: null, description: null, sessionId: "other" },
    ],
  }),
}));

const defaultProfile = {
  id: "default",
  name: "Default",
  primary: { provider: "example", model: "chat", reasoning: "provider-default", contextWindow: null },
  fallback: null,
};

afterEach(cleanup);

it("shows what a session shared, its pending work and its model profile", async () => {
  modelProfiles.mockResolvedValue([
    defaultProfile,
    {
      id: "p_deep",
      name: "Deep",
      primary: { provider: "example", model: "deep", reasoning: "high", contextWindow: null },
      fallback: null,
    },
  ]);
  setSessionProfile.mockResolvedValue({
    id: "s",
    name: "Viaje",
    default: true,
    createdAt: "",
    lastAt: "",
    modelProfile: "p_deep",
  });
  const page = (messages: object[], before: number | null) =>
    parseHistoryPage({ messages: messages.map((message) => ({ kind: "user", at: new Date().toISOString(), ...message })), cursor: 9, before });
  history
    .mockResolvedValueOnce(page([{ id: 8, text: "Read https://example.com/guide. Not https://[ but https://example.com/100%" }], 5))
    .mockResolvedValueOnce(
      page([{ id: 2, text: "", attachment: { path: "/m/plan.txt", name: "plan.txt", mime: "text/plain", bytes: 20 } }], null),
    );
  useAppStore.setState({
    activeId: "desk",
    view: "session",
    instances: [{ id: "desk", name: "Home", mode: "local", baseUrl: "http://localhost", createdAt: 1 }],
    toasts: [],
  });
  useSessionsStore
    .getState()
    .setSessions("desk", [{ id: "s", name: "Viaje", default: true, createdAt: "", lastAt: "" }]);
  render(<ProfileScreen />);
  expect(await screen.findByText("2 open, 1 overdue")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Files 1" }));
  expect(screen.getByText("plan.txt")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Links 2" }));
  expect(screen.getByTitle("https://example.com/guide")).toBeTruthy();
  expect(screen.getByTitle("https://example.com/100%").textContent).toContain("/100%");
  expect(history).toHaveBeenLastCalledWith(expect.objectContaining({ before: 5, sessionId: "s" }));

  fireEvent.click(screen.getByRole("button", { name: "Model profile" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Deep/ }));
  await waitFor(() => expect(setSessionProfile).toHaveBeenCalledWith("s", "p_deep"));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Model profile" }).textContent).toContain("Deep"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Model profile" }));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().view).toBe("session");
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(useAppStore.getState().view).toBe("chat");
  act(() => useAppStore.setState({ view: "session" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(useAppStore.getState().view).toBe("chat");
  act(() => useAppStore.setState({ view: "session" }));

  fireEvent.click(await screen.findByRole("button", { name: "Model profile" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit model profiles" }));
  expect(useAppStore.getState()).toMatchObject({
    view: "settings",
    settingsSection: "agent",
    settingsFocus: "settings-model-profiles",
  });
});
