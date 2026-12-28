// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSessionById } from "../../src/renderer/src/session/manager";
import { Sidebar } from "../../src/renderer/src/components/sidebar/Sidebar";
import { parsePushEvent, parseSessionList, type Session } from "../../src/renderer/src/api/models";
import { useAppStore } from "../../src/renderer/src/store/app";
import { applyServerEvent, emptyChat, useChatStore } from "../../src/renderer/src/store/chat";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

const createSession = vi.fn<(instanceId: string, name: string) => Promise<Session>>();
const deleteSession = vi.fn<(instanceId: string, id: string) => Promise<unknown>>();
const deletedSessions = vi.fn();
const restoreSession = vi.fn(async (_id: string) => undefined);
const purgeSession = vi.fn(async (_id: string) => undefined);
const renameInstance = vi.fn<(name: string) => Promise<string>>();

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({ renameInstance, deletedSessions, restoreSession, purgeSession }),
  refreshSessions: async (instanceId: string) => {
    const { byInstance, setSessions } = useSessionsStore.getState();
    setSessions(instanceId, [...(byInstance[instanceId]?.list ?? [])]);
  },
  createSession: (instanceId: string, name: string) => createSession(instanceId, name),
  deleteSession: (instanceId: string, id: string) => deleteSession(instanceId, id),
  openSessionById: vi.fn(),
  reloadHistory: vi.fn(),
  selectSession: vi.fn(),
  stopSession: vi.fn(),
}));

function session(id: string, name: string, isDefault = false): Session {
  return {
    id,
    name,
    default: isDefault,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastAt: "2026-01-02T00:00:00.000Z",
  };
}

function setup(sessions: Session[]) {
  useAppStore.setState({
    instances: [
      { id: "inst-1", name: "kou", baseUrl: "http://127.0.0.1:8788", mode: "local", createdAt: 1 },
    ],
    activeId: "inst-1",
    screen: "app",
    view: "chat",
    unread: {},
  });
  useSessionsStore.setState({ byInstance: {}, unread: {} });
  useChatStore.setState({ chats: {} });
  useSessionsStore.getState().setSessions("inst-1", sessions);
}

function openModal() {
  const original = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  return () => {
    HTMLDialogElement.prototype.showModal = original;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  deletedSessions.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
});

describe("sidebar sessions", () => {
  it("finds a session on another instance without accents and opens the right thread", () => {
    setup([session("s-1", "Agenda", true)]);
    const [first] = useAppStore.getState().instances;
    if (!first) throw new Error("Missing instance");
    useAppStore.setState({ instances: [first, { ...first, id: "inst-2", name: "Casa" }] });
    useSessionsStore.getState().setSessions("inst-2", [session("s-2", "Revisión")]);
    render(<Sidebar />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "revision" } });
    expect(screen.queryByText("Agenda")).toBeNull();
    fireEvent.click(screen.getByText("Revisión"));
    expect(openSessionById).toHaveBeenCalledWith("inst-2", "s-2");
    expect(screen.getByText("Agenda")).toBeTruthy();
  });

  it("reorders instances by dragging or from the keyboard and saves the order", () => {
    setup([session("s-1", "Agenda", true)]);
    const [first] = useAppStore.getState().instances;
    if (!first) throw new Error("Missing instance");
    useAppStore.setState({
      instances: [first, { ...first, id: "inst-2", name: "Casa" }, { ...first, id: "inst-3", name: "Taller" }],
    });
    const reorder = vi.fn(async () => undefined);
    vi.stubGlobal("kou", { instances: { reorder } });
    try {
      render(<Sidebar />);
      const row = (name: string) => screen.getByTitle(name);
      const dataTransfer = {};
      fireEvent.dragStart(row("Taller"), { dataTransfer });
      fireEvent.dragOver(row("kou"), { dataTransfer });
      fireEvent.drop(row("kou"), { dataTransfer });
      expect(reorder).toHaveBeenLastCalledWith(["inst-3", "inst-1", "inst-2"]);

      fireEvent.keyDown(row("Taller"), { key: "ArrowDown", altKey: true });
      expect(reorder).toHaveBeenLastCalledWith(["inst-1", "inst-3", "inst-2"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps each session emblem, shows the current mark and supports auto", async () => {
    setup([session("a", "Agenda", true), session("b", "Work")]);
    const restore = openModal();
    try {
      const { container } = render(<Sidebar />);
      const marks = () =>
        [...container.querySelectorAll(".session-glyph svg")].map((svg) =>
          svg.getAttribute("data-emblem"),
        );
      expect(new Set(marks()).size).toBe(2);
      const other = marks()[1];
      const current = marks()[0];
      fireEvent.click(screen.getByRole("button", { name: "Actions for Agenda" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Edit session" }));
      const grid = document.querySelector(".emblem-grid");
      expect(grid?.querySelectorAll("button")).toHaveLength(12);
      const auto = screen.getByRole("button", { name: "Assign automatically" });
      expect(auto.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Artemis" }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(marks()).toEqual(["artemis", other]));
      act(() =>
        useSessionsStore
          .getState()
          .setSessions("inst-1", [session("a", "Calendar", true), session("b", "Work")]),
      );
      expect(marks()).toEqual(["artemis", other]);
      expect(localStorage.getItem("kou.session-emblems.v1")).toContain("artemis");

      fireEvent.click(screen.getByRole("button", { name: "Actions for Calendar" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Edit session" }));
      expect(screen.getByRole("button", { name: "Artemis" }).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Assign automatically" }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(marks()[0]).toBe(current));
    } finally {
      restore();
    }
  });

  it("moves a session with a new message up without changing the active conversation", () => {
    setup([session("s-1", "First", true), session("s-2", "Second")]);
    const { container } = render(<Sidebar />);
    act(() => useChatStore.getState().updateChat("inst-1:s-2", chat => ({
      ...chat, items: [{ kind: "assistant", key: "e-2", id: 2, at: Date.parse("2026-02-10"), text: "Ready", attachments: [] }],
    })));
    expect(container.querySelector(".sidebar-session-name")?.textContent).toBe("Second");
    expect(container.querySelector(".sidebar-session.is-active .sidebar-session-name")?.textContent).toBe("First");
  });

  it("folds each instance on its own and acts on the session's own instance", async () => {
    setup([session("s-1", "Agenda", true)]);
    const [first] = useAppStore.getState().instances;
    if (!first) throw new Error("Missing instance");
    useAppStore.setState({ instances: [first, { ...first, id: "inst-2", name: "Casa" }] });
    useSessionsStore.getState().setSessions("inst-2", [session("s-2", "Compras", true), session("s-3", "Viaje")]);
    deleteSession.mockResolvedValue({ deleted: "s-3", defaultId: "s-2" });
    render(<Sidebar />);
    const casa = screen.getByTitle("Casa");
    expect([screen.queryByText("Agenda"), screen.queryByText("Compras")]).not.toContain(null);

    fireEvent.click(casa);
    expect(casa.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Compras")).toBeNull();
    expect(screen.getByText("Agenda")).toBeTruthy();
    fireEvent.click(casa);
    expect(screen.getByText("Compras")).toBeTruthy();
    expect(screen.getByText("Agenda")).toBeTruthy();
    expect(useAppStore.getState().activeId).toBe("inst-1");

    fireEvent.click(screen.getByRole("button", { name: "Actions for Viaje" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("inst-2", "s-3"));
  });

  it("opens routines, tasks, integrations and settings from the sidebar", () => {
    setup([session("s-1", "Kou", true)]);
    render(<Sidebar />);
    for (const name of ["Routines", "Tasks", "Integrations"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(useAppStore.getState().view).toBe(name.toLowerCase());
    }
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(useAppStore.getState().view).toBe("settings");
  });

  it("omits the default badge and disables delete when it is the last one", () => {
    setup([session("s-1", "Kou", true)]);
    render(<Sidebar />);
    expect(screen.getByText("Kou")).toBeTruthy();
    expect(screen.queryByText("Default")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Kou" }));
    const remove = screen.getByRole("menuitem", { name: "Delete" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(screen.getByText("You can't delete the only session.")).toBeTruthy();
  });

  it("asks for confirmation warning about bound routines and deletes the chosen session", async () => {
    setup([session("s-1", "Kou", true), session("s-2", "Trabajo")]);
    deleteSession.mockResolvedValue({ deleted: "s-2", defaultId: "s-1" });
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Trabajo" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Trabajo");
    expect(dialog.textContent).toContain("routines or notifications bound to this session");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("inst-1", "s-2"));
  });

  it("marks each working session beside its unread badge and keeps the mark while searching", () => {
    setup([session("s-1", "Agenda", true), session("s-2", "Work"), session("s-3", "Later")]);
    const working = () => ({ ...emptyChat(), working: true });
    useChatStore.setState({
      chats: {
        "inst-1:s-1": working(),
        "inst-1:s-2": working(),
        "inst-1:s-3": emptyChat(),
      },
    });
    useSessionsStore.setState({ unread: { "inst-1:s-2": 2 } });
    render(<Sidebar />);
    const row = (name: string) => screen.getByText(name).closest(".sidebar-session");
    const agendaMark = row("Agenda")?.querySelector(".sidebar-session-working");
    const workMark = row("Work")?.querySelector(".sidebar-session-working");
    expect(agendaMark?.getAttribute("aria-label")).toBe("Working…");
    expect(agendaMark?.getAttribute("title")).toBe("Working…");
    expect(workMark?.getAttribute("aria-label")).toBe("Working…");
    expect(row("Work")?.querySelector(".badge")?.textContent).toBe("2");
    expect(row("Later")?.querySelector(".sidebar-session-working")).toBeNull();

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Work" } });
    expect(screen.queryByText("Agenda")).toBeNull();
    expect(row("Work")?.querySelector(".sidebar-session-working")?.getAttribute("aria-label")).toBe(
      "Working…",
    );
  });

  it("renders last-message previews as plain text and keeps drafts literal", () => {
    setup([session("s-1", "Kou", true)]);
    const markdown =
      "# Title\n\n**Bold** _italic_ ~~strike~~ [link](https://example.com) `code`\n\n- one\n- two my_file";
    const chat = emptyChat();
    chat.items.push({ id: 1, key: "e-1", kind: "assistant", at: 2, text: markdown, attachments: [] });
    useChatStore.setState({ chats: { "inst-1:s-1": chat } });
    const { container } = render(<Sidebar />);
    const preview = container.querySelector(".sidebar-session-preview");
    expect(preview?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      "Title Bold italic strike link code one two my_file",
    );
    expect(preview?.querySelector("strong, em, del, h1, a, code, ul, li")).toBeNull();
    act(() => {
      useChatStore.setState({ chats: { "inst-1:s-1": { ...chat, draftText: "**draft** _literal_" } } });
    });
    expect(container.querySelector(".sidebar-session-preview")?.textContent).toContain(
      "**draft** _literal_",
    );
  });

  it("previews chats it has not opened with what the server last told", () => {
    const listed = parseSessionList({ sessions: [
      { id: "s-1", name: "Kou", lastMessage: { id: 4, role: "assistant", text: "Server words", at: "2026-01-02T00:00:00.000Z" } },
      { id: "s-2", name: "Work", lastMessage: { id: 5, role: "user", text: "", at: "2026-01-02T00:00:00.000Z", attachment: { mime: "audio/ogg", name: "a.ogg" } } },
      { id: "s-3", name: "Old server" },
    ] });
    setup(listed);
    const { container } = render(<Sidebar />);
    const previews = () => Array.from(container.querySelectorAll(".sidebar-session")).map((row) =>
      [row.querySelector(".sidebar-session-name")?.textContent, row.querySelector(".sidebar-session-preview")?.textContent?.trim()]);
    expect(previews()).toEqual([["Kou", "Server words"], ["Work", "Voice note"], ["Old server", undefined]]);
    const chat = emptyChat();
    chat.items.push({ id: 6, key: "e-6", kind: "assistant", at: Date.parse("2026-01-03T00:00:00.000Z"), text: "Newer here", attachments: [] });
    act(() => useChatStore.setState({ chats: { "inst-1:s-1": chat } }));
    expect(previews()[0]).toEqual(["Kou", "Newer here"]);
  });

  it("shows only the waiting mark when a session also has unread messages", () => {
    setup([session("s-1", "Kou", true)]);
    const approval = parsePushEvent({
      id: 1,
      kind: "approval",
      requestId: "req-1",
      tool: "shell",
      text: "Run?",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const chat = applyServerEvent(emptyChat(), approval).chat;
    useChatStore.setState({ chats: { "inst-1:s-1": chat } });
    useSessionsStore.setState({ unread: { "inst-1:s-1": 3 } });
    const { container } = render(<Sidebar />);
    const sessionBadge = container.querySelector(".sidebar-session .badge");
    const instanceBadge = () => container.querySelector(".sidebar-instance .badge");
    expect(instanceBadge()).toBeNull();
    expect(sessionBadge?.textContent).toBe("!");
    expect(sessionBadge?.getAttribute("aria-label")).toBe("Action needed, 3 unread");
    // A folded instance answers for the sessions it hides.
    fireEvent.click(container.querySelector(".sidebar-row") as HTMLElement);
    expect(instanceBadge()?.textContent).toBe("!");
    expect(instanceBadge()?.getAttribute("aria-label")).toBe("Action needed, 3 unread");
  });

  it("shows a friendly duplicate-name error in the create dialog", async () => {
    setup([session("s-1", "Kou", true)]);
    createSession.mockRejectedValueOnce(new Error("duplicate_name"));
    render(<Sidebar />);
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Kou" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByText("A session with that name already exists.")).toBeTruthy(),
    );
    expect(createSession).toHaveBeenCalledWith("inst-1", "Kou");
  });

  it("restores or permanently deletes a recently deleted session", async () => {
    setup([session("s-1", "Kou", true), session("s-2", "Work")]);
    const purgeAt = Date.now() + 2.5 * 86_400_000;
    deletedSessions.mockResolvedValue([{ id: "d-1", name: "Trip", purgeAt }, { id: "d-2", name: "Notes", purgeAt }]);
    render(<Sidebar />);
    expect((await screen.findByText("Recently deleted (2)")).parentElement?.textContent).toContain("3 days left");

    deletedSessions.mockResolvedValue([{ id: "d-2", name: "Notes", purgeAt }]);
    fireEvent.click(screen.getByRole("button", { name: "Restore Trip" }));
    await screen.findByText("Recently deleted (1)");
    expect(restoreSession).toHaveBeenCalledWith("d-1");

    deletedSessions.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Delete Notes now" }));
    expect(purgeSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete now" }));
    await waitFor(() => expect(screen.queryByText(/Recently deleted/)).toBeNull());
    expect(purgeSession).toHaveBeenCalledWith("d-2");
  });

  it.each([
    [null, "This can't be undone."],
    [[], "restore it from Recently deleted for 7 days"],
  ])("explains what deleting does when the server lists %j as deleted", async (list, text) => {
    setup([session("s-1", "Kou", true), session("s-2", "Work")]);
    deletedSessions.mockResolvedValue(list);
    render(<Sidebar />);
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Work" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(screen.getByRole("dialog").textContent).toContain(text);
    expect(screen.queryByText(/Recently deleted \(/)).toBeNull();
  });

  it("renames the profile from the instance menu", async () => {
    setup([session("s-1", "Kou", true)]);
    renameInstance.mockResolvedValueOnce("Casa");
    const update = vi.fn(async () => undefined);
    const list = vi.fn(async () => ({
      instances: [
        { id: "inst-1", name: "Casa", baseUrl: "http://127.0.0.1:8788", mode: "local", createdAt: 1 },
      ],
      activeId: "inst-1",
    }));
    vi.stubGlobal("kou", { instances: { update, list } });
    try {
      render(<Sidebar />);
      fireEvent.click(screen.getByRole("button", { name: "Options for kou" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Change name" }));
      const input = screen.getByLabelText("Name") as HTMLInputElement;
      expect(input.value).toBe("kou");
      fireEvent.change(input, { target: { value: "Casa" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await Promise.resolve();
      });
      await waitFor(() => expect(renameInstance).toHaveBeenCalledWith("Casa"));
      await waitFor(() => expect(update).toHaveBeenCalledWith("inst-1", { name: "Casa" }));
      expect(useAppStore.getState().instances[0]?.name).toBe("Casa");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
