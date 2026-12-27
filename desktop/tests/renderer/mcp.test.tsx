// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IntegrationsScreen } from "../../src/renderer/src/screens/IntegrationsScreen";
import { useAppStore } from "../../src/renderer/src/store/app";
import { McpPanel } from "../../src/renderer/src/screens/McpPanel";

const inventory = vi.fn();

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({ inventory }),
}));

function bridge(extra: Record<string, unknown> = {}) {
  const mcp: Record<string, ReturnType<typeof vi.fn>> = {
    list: vi.fn(async () => []),
    add: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    reload: vi.fn(async () => {}),
    ...extra,
  };
  vi.stubGlobal("kou", { mcp });
  return mcp as typeof mcp & {
    list: ReturnType<typeof vi.fn>;
    add: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    reload: ReturnType<typeof vi.fn>;
    access: ReturnType<typeof vi.fn>;
    setAccess: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  inventory.mockReset();
  inventory.mockResolvedValue({ mcp: [], loading: false });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("opens directly on the active profile's MCP inventory", async () => {
  useAppStore.setState({ activeId: "remote", instances: [] });
  render(<IntegrationsScreen />);
  await waitFor(() => expect(inventory).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "Add integration" })).toBeNull();
});

it("adds a local HTTP server, refreshes names and shows it as pending", async () => {
  const list = vi.fn(async () => ["calendar", "notes"]).mockResolvedValueOnce(["calendar"]);
  const { add } = bridge({ list });
  inventory.mockResolvedValue({
    mcp: [{ name: "calendar", version: "1.0.0", active: false, tools: [] }],
    loading: false,
  });

  render(<McpPanel activeId="desk" local />);
  expect(await screen.findByText("calendar")).toBeTruthy();
  expect(screen.getByText("Offline")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Add integration" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "notes" } });
  fireEvent.change(screen.getByLabelText("Address"), {
    target: { value: "https://example.com/mcp" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));

  await waitFor(() => expect(add).toHaveBeenCalledWith({ name: "notes", url: "https://example.com/mcp" }));
  expect(await screen.findByText("notes")).toBeTruthy();
  expect(screen.getByText("Not connected yet")).toBeTruthy();
  expect(screen.getByText("Saved. Waiting for it to connect.")).toBeTruthy();
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(inventory).toHaveBeenCalled();
});

it("says the integrations could not be loaded instead of listing them as pending", async () => {
  bridge({ list: vi.fn(async () => ["calendar"]) });
  inventory.mockRejectedValueOnce(new Error("down"));
  inventory.mockResolvedValue({
    mcp: [{ name: "calendar", version: "1.0.0", active: true, tools: ["today"] }],
    loading: false,
  });

  render(<McpPanel activeId="desk" local />);
  expect(await screen.findByText("Could not load the integrations.")).toBeTruthy();
  expect(screen.queryByText("Not connected yet")).toBeNull();
  fireEvent.click(within(screen.getByRole("alert")).getByRole("button"));
  expect(await screen.findByText("calendar")).toBeTruthy();
});

it("shows remote MCP servers read-only without bridge management", async () => {
  const { list, add, remove, reload } = bridge({ list: vi.fn(async () => ["calendar"]) });
  inventory.mockResolvedValue({
    mcp: [
      { name: "calendar", version: "1.0.0", active: true, tools: ["today"] },
      { name: "search", version: "2.0.0", active: false, tools: [] },
    ],
    loading: false,
  });

  render(<McpPanel activeId="remote" local={false} />);
  expect(await screen.findByText("calendar")).toBeTruthy();
  expect(screen.getByText("Connected", { selector: ".mcp-status" })).toBeTruthy();
  expect(screen.getByText("1 tool")).toBeTruthy();
  expect(screen.getByText(/manage them on the computer running the server/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add integration" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  expect(list).not.toHaveBeenCalled();
  expect(add).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});

it("sends access only when a default permission is chosen while adding a server", async () => {
  const { add } = bridge();
  render(<McpPanel activeId="desk" local />);
  await screen.findByText("No integrations yet.");
  fireEvent.click(screen.getByRole("button", { name: "Add integration" }));

  const readOnly = screen.getByLabelText("Read only") as HTMLInputElement;
  const ask = screen.getByLabelText("Ask before every tool") as HTMLInputElement;
  expect(readOnly.checked).toBe(false);
  expect(ask.checked).toBe(false);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "local-tools" } });
  fireEvent.click(screen.getByRole("button", { name: "Command" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "node" } });
  fireEvent.click(readOnly);
  fireEvent.click(ask);
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));

  await waitFor(() =>
    expect(add).toHaveBeenCalledWith({
      name: "local-tools",
      command: "node",
      args: [],
      access: { readOnly: true, ask: true, tools: {} },
    }),
  );
});

it("edits and saves permissions for a managed local server", async () => {
  const access = vi.fn(async () => ({
    readOnly: false,
    ask: true,
    tools: { today: "deny" as const },
  }));
  const { setAccess } = bridge({ list: vi.fn(async () => ["calendar", "notes"]), access, setAccess: vi.fn(async () => true) });
  inventory.mockResolvedValue({
    mcp: [
      { name: "calendar", version: "1.0.0", active: true, tools: ["today", "create"] },
      { name: "notes", version: "1.0.0", active: false, tools: [] },
    ],
    loading: false,
  });

  render(<McpPanel activeId="desk" local />);
  expect(await screen.findByText("calendar")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Permissions for calendar" }));
  await waitFor(() => expect(access).toHaveBeenCalledWith("calendar"));

  const readOnly = (await screen.findByLabelText("Read only")) as HTMLInputElement;
  const today = screen.getByLabelText("Permission for today") as HTMLSelectElement;
  const create = screen.getByLabelText("Permission for create") as HTMLSelectElement;
  expect(today.value).toBe("deny");
  expect(create.value).toBe("inherit");

  fireEvent.click(readOnly);
  fireEvent.change(today, { target: { value: "inherit" } });
  fireEvent.change(create, { target: { value: "ask" } });
  fireEvent.click(screen.getByRole("button", { name: "Save permissions" }));

  await waitFor(() =>
    expect(setAccess).toHaveBeenCalledWith("calendar", {
      readOnly: true,
      ask: true,
      tools: { create: "ask" },
    }),
  );
  expect(await screen.findByText("Permissions saved.")).toBeTruthy();
});

it("keeps permission state scoped per managed server and closes on cancel", async () => {
  const access = vi.fn(async (name: string) => ({
    readOnly: name === "notes",
    ask: false,
    tools: {},
  }));
  const { setAccess } = bridge({ list: vi.fn(async () => ["calendar", "notes"]), access, setAccess: vi.fn(async () => false) });
  inventory.mockResolvedValue({
    mcp: [
      { name: "calendar", version: "1.0.0", active: true, tools: ["today"] },
      { name: "notes", version: "1.0.0", active: true, tools: ["list"] },
    ],
    loading: false,
  });

  render(<McpPanel activeId="desk" local />);
  expect(await screen.findByText("calendar")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Permissions for calendar" }));
  expect(await screen.findByLabelText("Permission for today")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Permissions for notes" }));
  expect(await screen.findByLabelText("Permission for list")).toBeTruthy();
  expect(screen.queryByLabelText("Permission for today")).toBeNull();
  expect((screen.getByLabelText("Read only") as HTMLInputElement).checked).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Save permissions" }));
  await waitFor(() =>
    expect(setAccess).toHaveBeenCalledWith("notes", { readOnly: true, ask: false, tools: {} }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("Permission for list")).toBeNull();
});

it("reports permission load errors and does not configure unowned servers", async () => {
  const { setAccess } = bridge({ list: vi.fn(async () => ["calendar"]), setAccess: vi.fn(async () => true),
    access: vi.fn(async () => {
      throw new Error("boom");
    }),
  });
  inventory.mockResolvedValue({
    mcp: [
      { name: "calendar", version: "1.0.0", active: true, tools: ["today"] },
      { name: "unmanaged", version: "1.0.0", active: true, tools: ["read"] },
    ],
    loading: false,
  });

  render(<McpPanel activeId="desk" local />);
  expect(await screen.findByText("calendar")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Permissions for unmanaged" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Permissions for calendar" }));
  expect(await screen.findByText("Could not update permissions.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save permissions" })).toBeNull();
  expect(setAccess).not.toHaveBeenCalled();
});
