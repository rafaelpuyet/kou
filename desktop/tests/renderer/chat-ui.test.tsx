// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseHistoryPage, parsePushEvent } from "../../src/renderer/src/api/models";
import { ChatTimeline } from "../../src/renderer/src/components/chat/ChatTimeline";
import { ApprovalRequest } from "../../src/renderer/src/components/chat/ApprovalRequest";
import { SearchBar } from "../../src/renderer/src/components/chat/SearchBar";
import { ErrorCard } from "../../src/renderer/src/components/chat/ErrorCard";
import { ChatHeader } from "../../src/renderer/src/components/chat/ChatHeader";
import { ToolGroup } from "../../src/renderer/src/components/chat/TimelineItemView";
import { TaskPicker } from "../../src/renderer/src/components/chat/TaskPicker";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";
import { applyServerEvent, chatFromHistoryPage, emptyChat, prependHistoryPage, type InstanceChat, type ToolItem } from "../../src/renderer/src/store/chat";
import type { TodoSummary } from "../../src/renderer/src/api/models";

const todos = vi.hoisted(() => vi.fn());

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({ todos }),
  retryTurn: vi.fn(),
}));

afterEach(cleanup);

function tool(id: number, name: string, detail: string): ToolItem {
  return { kind: "tool", key: `e-${id}`, id, tool: name, detail, at: id };
}

describe("tool groups", () => {
  it("collapses several steps into one row, expands inline and labels a single step in singular", () => {
    const { unmount } = render(
      <ToolGroup
        items={[tool(1, "read", "notes.md"), tool(2, "bash", "npm test"), tool(3, "edit", "a.ts")]}
      />,
    );
    const toggle = screen.getByRole("button", { name: /3 steps/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByText("notes.md")).toHaveLength(0);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelectorAll(".tool-group-list .tool-row.is-nested")).toHaveLength(3);
    expect(screen.getByText("notes.md")).toBeTruthy();
    unmount();
    render(<ToolGroup items={[tool(1, "read", "notes.md")]} />);
    expect(screen.getByRole("button", { name: /1 step/ })).toBeTruthy();
  });

  it("labels the widget tool as Widget with its icon", () => {
    const { container } = render(<ToolGroup items={[tool(1, "widget", "show")]} />);
    fireEvent.click(screen.getByRole("button", { name: /1 step/ }));
    expect(screen.getByText("Widget")).toBeTruthy();
    expect(container.querySelector(".tool-row")?.getAttribute("title")).toBe("Widget · Show");
    expect(container.querySelector(".tool-icon svg")?.innerHTML).toBeTruthy();
  });
});

describe("chat header", () => {
  function header() {
    const handlers = {
      onOpenProfile: vi.fn(),
      onStartCall: vi.fn(),
      onOpenSearch: vi.fn(),
    };
    render(
      <ChatHeader
        instanceName="kou"
        sessionName="Agenda"
        status="ready"
        working={false}
        {...handlers}
      />,
    );
    return handlers;
  }

  it("shows only the generic working status while a turn is running", () => {
    render(
      <ChatHeader
        instanceName="kou"
        sessionName="Agenda"
        status="ready"
        working
        onOpenProfile={vi.fn()}
        onStartCall={vi.fn()}
        onOpenSearch={vi.fn()}
      />,
    );
    const status = document.querySelector(".chat-header-status");
    expect(status?.textContent).toBe("kou, Working…");
    expect(status?.getAttribute("title")).toBe("Working…");
    expect(status?.textContent).not.toContain("shell");
  });

  it("opens the profile from the header and leaves navigation to the sidebar", () => {
    const handlers = header();
    expect(screen.getByText("Agenda")).toBeTruthy();
    fireEvent.click(screen.getByText("Agenda"));
    expect(handlers.onOpenProfile).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Routines" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
    expect(document.querySelector(".chat-header-menu")).toBeNull();
    expect(screen.queryByLabelText("Model profile")).toBeNull();
  });
});

it("opens a match from the search preview and keeps keyboard focus in the field", () => {
  const pick = vi.fn();
  const items = [tool(1, "read", "agenda.txt"), tool(2, "read", "agenda.md")];
  render(
    <SearchBar
      query="agenda"
      matchKeys={items.map((item) => item.key)}
      items={items}
      activeIndex={0}
      onPick={pick}
      onQueryChange={vi.fn()}
      onPrev={vi.fn()}
      onNext={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Show matches" }));
  fireEvent.click(screen.getByRole("button", { name: /\.md/ }));
  expect(pick).toHaveBeenCalledWith(1);
  expect(document.activeElement).toBe(screen.getByRole("textbox"));
});

it("ignores a stale task list failure after reconnecting and finishing a newer load", async () => {
  const requests: Array<{
    resolve: (items: TodoSummary[]) => void;
    reject: (error: Error) => void;
  }> = [];
  todos.mockImplementation(
    () =>
      new Promise<TodoSummary[]>((resolve, reject) => {
        requests.push({ resolve, reject });
      }),
  );
  useSessionsStore.setState({
    byInstance: {
      inst: { list: [], activeId: null, status: "ready", error: null },
    },
    unread: {},
  });
  render(<TaskPicker activeId="inst" onClose={vi.fn()} onPick={vi.fn()} />);
  await waitFor(() => expect(requests).toHaveLength(1));
  act(() => {
    useSessionsStore.getState().setStatus("inst", "offline");
  });
  act(() => {
    useSessionsStore.getState().setStatus("inst", "ready");
  });
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => {
    requests[1]!.resolve([
      { id: "t-1", title: "Fresh task", due: null, description: null, sessionId: null },
    ]);
    await Promise.resolve();
  });
  await act(async () => {
    requests[0]!.reject(new Error("old failure"));
    await Promise.resolve();
  });
  expect(screen.getByText("Fresh task")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("groups tasks by session, opens one to read it and attaches it only on request", async () => {
  todos.mockResolvedValue([
    { id: "t-1", title: "Plan", due: null, description: "Review the **budget**", sessionId: "s-2" },
    { id: "t-2", title: "Legacy", due: null, description: null, sessionId: null },
  ]);
  const now = "2026-01-01T00:00:00.000Z";
  useSessionsStore.setState({
    byInstance: {
      inst: {
        list: [
          { id: "s-1", name: "Home", default: true, createdAt: now, lastAt: now },
          { id: "s-2", name: "Work", default: false, createdAt: now, lastAt: now },
        ],
        activeId: "s-1",
        status: "ready",
        error: null,
      },
    },
    unread: {},
  });
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<TaskPicker activeId="inst" onClose={onClose} onPick={onPick} />);
  await screen.findByText("Plan");
  const sections = Array.from(document.querySelectorAll(".routine-group"));
  expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual(["Home", "Work"]);
  expect(sections[0]?.textContent).toContain("Legacy");
  expect(sections[1]?.textContent).toContain("Plan");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "work" } });
  expect(screen.getByText("Plan")).toBeTruthy();
  expect(screen.queryByText("Legacy")).toBeNull();
  fireEvent.click(screen.getByText("Plan"));
  expect(onPick).not.toHaveBeenCalled();
  expect(document.querySelector(".task-detail strong")?.textContent).toBe("budget");
  fireEvent.click(screen.getByRole("button", { name: "Use in the chat" }));
  expect(onPick).toHaveBeenCalledWith({
    id: "t-1",
    title: "Plan",
    due: null,
    description: "Review the **budget**",
    sessionId: "s-2",
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it("explains a known failure and folds what the provider said, with its recovery actions", () => {
  render(
    <ErrorCard
      activeId="a"
      sessionId="s"
      item={{
        kind: "error",
        key: "error",
        id: 13,
        at: 2,
        error: { code: "rate_limit", message: "High demand for free models right now. Please try again shortly.", retryable: true, actions: ["retry", "model"] },
      }}
    />,
  );
  expect(screen.getByRole("status").textContent).toContain("The provider isn't taking more messages for now.");
  expect(screen.getByRole("status").textContent).not.toContain("High demand");
  expect(screen.getByText("Error details").closest("details")?.textContent).toContain("High demand for free models right now. Please try again shortly.");
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Change model" })).toBeTruthy();
});

it("keeps long provider failures folded and recovery actions in reach", () => {
  const message = "Failed to finish the request. ".repeat(12).trim();
  render(
    <ErrorCard
      activeId="a"
      sessionId="s"
      item={{
        kind: "error",
        key: "error",
        id: 12,
        at: 1,
        error: { code: "unexpected", message, retryable: true, actions: ["model"] },
      }}
    />,
  );
  expect(screen.getByRole("status").textContent).toContain("Reply not completed");
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Change model" })).toBeTruthy();
  const details = screen.getByText(message).closest("details");
  expect(details?.open).toBe(false);
  fireEvent.click(screen.getByText("Error details"));
  expect(details?.open).toBe(true);
});

it("tells who a permission is for apart from what it says, and keeps other calls as they came", () => {
  const event = (details: object, extra: object = {}) =>
    parsePushEvent({ id: 1, kind: "approval", requestId: "r", text: "mcp", reasonCode: "mcp.ask", details: JSON.stringify(details), preview: "{…", ...extra });
  const notice = () => screen.queryByText(/Part of the content is not shown/);
  const { container, rerender } = render(
    <ApprovalRequest event={event({ body: "The report is ready", confirm: true, to: ["ana@example.com", "leo@example.com"] })} />,
  );
  expect([...container.querySelectorAll("dl > div")].map((row) => row.textContent)).toEqual([
    "Toana@example.com, leo@example.com",
    "MessageThe report is ready",
    "confirmtrue",
  ]);
  expect(notice()).toBeNull();
  rerender(<ApprovalRequest event={event({ body: "Long…", to: "ana@example.com" }, { detailsShortened: true })} />);
  expect(container.querySelector("dl")?.textContent).toContain("ana@example.com");
  expect(notice()).toBeTruthy();
  rerender(<ApprovalRequest event={event({ to: "ana@example.com…", text: "Hi" }, { detailsShortened: true, recipientsShortened: true })} />);
  expect(screen.getByText(/Some recipients are missing/)).toBeTruthy();
  rerender(<ApprovalRequest event={event({}, { details: undefined, preview: '{"body":"Lo…' })} />);
  expect(notice()).toBeTruthy();
  rerender(<ApprovalRequest event={event({ path: "notes.md" })} />);
  expect(container.querySelector("dl")).toBeNull();
  expect(container.textContent).toContain("notes.md");
});

describe("failed replies", () => {
  const timeline = (chat: InstanceChat) => (
    <ChatTimeline
      activeId="desk"
      sessionId="s"
      chat={{ ...chat, status: "ready" }}
      searchQuery=""
      activeMatchKey={null}
      selectMode={false}
      selectedKeys={new Set()}
      onToggleSelect={() => undefined}
      onSelectItem={() => undefined}
      onOpenImage={() => undefined}
      onReply={() => undefined}
    />
  );
  const failure = (id: number, userMessageId?: number) => ({ id, kind: "error", code: "server", retryable: true, actions: ["retry", "model"], userMessageId });
  const receive = (chat: InstanceChat, ...events: object[]) =>
    events.reduce<InstanceChat>((current, event) => applyServerEvent(current, parsePushEvent(event)).chat, chat);
  const history = (...messages: object[]) => parseHistoryPage({ messages, approvals: [], cursor: 9, before: null });
  const errors = () => screen.queryAllByRole("button", { name: "Retry" }).length;

  it("leaves with the next message, before the server answers, and comes back only if that one fails", async () => {
    const failed = receive(emptyChat(), { id: 1, kind: "user", text: "hi" }, failure(2, 1));
    const view = render(timeline(failed));
    expect(errors()).toBe(1);
    const sent: InstanceChat = {
      ...failed,
      items: [...failed.items, { kind: "user", key: "local-1", id: 0, text: "again", at: 3, attachments: [], status: "sending" } as never],
    };
    view.rerender(timeline(sent));
    await waitFor(() => expect(view.container.querySelector(".error-card")).toBeNull());
    expect(screen.getByText("again")).toBeTruthy();
    view.rerender(timeline(receive(failed, { id: 3, kind: "user", text: "again" }, failure(4, 3))));
    expect(view.container.querySelectorAll(".error-card")).toHaveLength(1);
    expect(view.container.querySelector('[data-item-key="e-4"] .error-card')).toBeTruthy();
  });

  it("shows one after two failures in a row, and none of them while it retries", () => {
    const twice = receive(emptyChat(), { id: 1, kind: "user", text: "hi" }, failure(2, 1), failure(3, 1));
    const view = render(timeline(twice));
    expect(errors()).toBe(1);
    view.unmount();
    render(timeline(receive(twice, { id: 4, kind: "retry", errorId: 3 })));
    expect(errors()).toBe(0);
  });

  it("tells the same from history, also with older pages", () => {
    const answered = chatFromHistoryPage(
      history({ id: 5, kind: "user", text: "two" }, failure(6, 5), { id: 7, kind: "message", role: "assistant", text: "here it is" }),
      emptyChat(),
    );
    const view = render(timeline(answered));
    expect(errors()).toBe(0);
    view.rerender(timeline(prependHistoryPage(answered, history({ id: 1, kind: "user", text: "one" }, failure(2, 1)))));
    expect(screen.getByText("one")).toBeTruthy();
    expect(errors()).toBe(0);
  });

  it("stays while only a routine reports, and keeps what the routine said", () => {
    const chat = receive(emptyChat(), { id: 1, kind: "user", text: "hi" }, failure(2, 1), { id: 3, kind: "notice", code: "routine.exhausted", params: { job: "digest" } });
    const view = render(timeline(chat));
    expect(errors()).toBe(1);
    view.rerender(timeline(receive(chat, { id: 4, kind: "message", role: "assistant", text: "back" })));
    expect(screen.getByText(/digest/)).toBeTruthy();
  });
});
