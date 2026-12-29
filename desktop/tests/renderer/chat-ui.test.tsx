// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseHistoryPage, parsePushEvent } from "../../src/renderer/src/api/models";
import { ChatTimeline } from "../../src/renderer/src/components/chat/ChatTimeline";
import { UseRecord } from "../../src/renderer/src/components/chat/VaultApproval";
import { ApprovalCard } from "../../src/renderer/src/components/chat/ApprovalCard";
import { ApprovalRequest } from "../../src/renderer/src/components/chat/ApprovalRequest";
import { SearchBar } from "../../src/renderer/src/components/chat/SearchBar";
import { ErrorCard } from "../../src/renderer/src/components/chat/ErrorCard";
import { ChatHeader } from "../../src/renderer/src/components/chat/ChatHeader";
import { ToolGroup } from "../../src/renderer/src/components/chat/TimelineItemView";
import { TaskPicker } from "../../src/renderer/src/components/chat/TaskPicker";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";
import { applyServerEvent, chatFromHistoryPage, emptyChat, prependHistoryPage, type InstanceChat, type ToolItem } from "../../src/renderer/src/store/chat";
import type { TodoSummary } from "../../src/renderer/src/api/models";

const { todos, answerApproval } = vi.hoisted(() => ({ todos: vi.fn(), answerApproval: vi.fn() }));

vi.mock("../../src/renderer/src/session/manager", () => ({
  apiFor: async () => ({ todos }),
  answerApproval,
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

it("shows every task by session or only those of a chat, reads one apart and attaches it only on request", async () => {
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
  const picker = render(<TaskPicker activeId="inst" sessionId="s-1" onClose={onClose} onPick={onPick} />);
  await screen.findByText("Legacy");
  expect(screen.getByRole("heading", { name: "Tasks in this chat" })).toBeTruthy();
  expect(screen.queryByText("Plan")).toBeNull();
  picker.unmount();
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
  expect(screen.queryByRole("searchbox")).toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();
  expect(document.activeElement?.textContent).toContain("Plan");
  fireEvent.click(screen.getByText("Plan"));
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

it("asks for a saved password in one sentence and takes the PIN once approved, never showing its arguments", async () => {
  answerApproval.mockResolvedValue(undefined);
  const named = JSON.stringify({ title: "Power bill", site: "power.example.com" });
  const receive = (extra: object = {}) =>
    applyServerEvent(emptyChat(), parsePushEvent({
      id: 1, kind: "approval", requestId: "r", text: `vault: ${named}`, reasonCode: "vault.login", preview: named,
      requiresVaultUnlock: true, expiresAt: Date.now() + 60_000, options: [{ id: "once", text: "Allow" }, { id: "no", text: "No" }], ...extra,
    }));
  const { chat, effects } = receive();
  const [approval] = chat.approvals;
  if (!approval) throw new Error("no approval");
  expect(effects.notify?.text).toBe("Use Power bill on power.example.com");
  const card = (patch: object = {}) => <ApprovalCard approval={{ ...approval, ...patch }} activeId="desk" sessionId="s" />;
  const { container, rerender } = render(card());
  expect(container.textContent).toContain("Use Power bill on power.example.com");
  expect(container.textContent).not.toContain("{");
  expect(screen.queryByLabelText("6-digit PIN")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  expect(answerApproval).not.toHaveBeenCalled();
  const pin = screen.getByLabelText<HTMLInputElement>("6-digit PIN");
  expect(document.activeElement).toBe(pin);
  const enter = (value: string) => void (fireEvent.change(pin, { target: { value } }), fireEvent.submit(pin));
  enter("123");
  expect(screen.getByRole("alert").textContent).toBe("The PIN must be exactly 6 digits.");
  expect(answerApproval).not.toHaveBeenCalled();
  enter("123456");
  expect(answerApproval).toHaveBeenLastCalledWith("desk", "s", "r", "once", "123456", undefined, false);
  await waitFor(() => expect(pin.value).toBe(""));
  rerender(card({ errorCode: "wrong_pin", error: "x" }));
  expect(screen.getByRole("alert").textContent).toBe("Wrong PIN.");
  rerender(card({ errorCode: "locked_out", error: "x", lockoutUntil: Date.now() + 30_000 }));
  expect(screen.getByText(/Too many attempts/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  expect(answerApproval).toHaveBeenLastCalledWith("desk", "s", "r", "no");
  rerender(card({ resolvedSide: "once" }));
  expect(container.textContent).toBe("Allowed: Power bill on power.example.com");

  const paying = receive({ reasonCode: "vault.card", preview: JSON.stringify({ title: "Visa", site: "shop.example.com", receiver: "pay.example.net" }) });
  rerender(card({ event: paying.chat.approvals[0]?.event }));
  expect(container.textContent).toContain("Pay with Visa on shop.example.com");
  expect(container.textContent).toContain("pay.example.net receives the card details");
  const older = receive({ reasonCode: "vault.ask" });
  expect(older.effects.notify?.text).toBe("Kou needs your permission to use saved passwords and cards.");
  rerender(card({ event: older.chat.approvals[0]?.event }));
  expect(container.textContent).toContain("Kou needs your permission to use saved passwords and cards.");
  expect(container.textContent).not.toContain("Power bill");
});

it("waits for the drawn card, shows it apart from the page and falls back to the call when it cannot be drawn", async () => {
  answerApproval.mockResolvedValue(undefined);
  const register = vi.fn(async (_id: string, _html: string) => undefined);
  Object.defineProperty(window, "kou", { configurable: true, value: { widget: { register, release: vi.fn(async () => undefined) } } });
  const asked = applyServerEvent(emptyChat(), parsePushEvent({
    id: 1, kind: "approval", requestId: "r", text: "mcp", tool: "mcp", reasonCode: "mcp.ask", reasonParams: { tool: "publish", server: "social" },
    details: JSON.stringify({ body: "Hello", image: "https://img.example.com/a.png" }), designing: true,
    expiresAt: Date.now() + 3_600_000, options: [{ id: "once", text: "Yes" }, { id: "no", text: "No" }],
  })).chat;
  const drawn = (card?: object) => applyServerEvent(asked, parsePushEvent({ id: 2, kind: "approval-design", requestId: "r", card })).chat;
  const card = (chat: InstanceChat, patch: object = {}) => {
    const [approval] = chat.approvals;
    if (!approval) throw new Error("no approval");
    return <ApprovalCard approval={{ ...approval, ...patch }} activeId="desk" sessionId="s" />;
  };
  const { container, rerender } = render(card(asked));
  expect(screen.getByRole("status").textContent).toBe("Preparing the request");
  expect(screen.queryByRole("button")).toBeNull();

  const html = '<div class="k"><img src="https://img.example.com/a.png">Hello</div>';
  const ready = drawn({ html, go: "Publish", ok: "Published", no: "Not published" });
  rerender(card(ready));
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    if (!node) throw new Error("no frame");
    return node;
  });
  expect(screen.queryByRole("button")).toBeNull();
  const size = new MessageEvent("message", { data: { source: "kou-widget", type: "resize", height: 200 } });
  Object.defineProperty(size, "source", { value: frame.contentWindow });
  act(() => void window.dispatchEvent(size));
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Deny", "Publish"]);
  expect(register.mock.lastCall?.[1]).toContain('<img src="https://img.example.com/a.png"');
  fireEvent.click(screen.getByRole("button", { name: "Publish" }));
  expect(answerApproval).toHaveBeenLastCalledWith("desk", "s", "r", "once");
  rerender(card(ready, { resolvedSide: "once" }));
  expect(container.textContent).toBe("Published");
  rerender(card(ready, { expired: true }));
  expect(container.textContent).toBe("The request expired. Not published");
  cleanup();

  const raw = render(card(drawn()));
  expect(raw.container.textContent).toContain("Hello");
  expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
  raw.rerender(card(drawn(), { resolvedSide: "no" }));
  expect(raw.container.textContent).toBe("publish was not used");
  Reflect.deleteProperty(window, "kou");
});

it("shows an account or a payment with what it is for, lets the person pick and takes the PIN as it is typed", async () => {
  answerApproval.mockResolvedValue(undefined);
  const card = (type: "login" | "card", vault: object, patch: object = {}) => {
    const { chat, effects } = applyServerEvent(emptyChat(), parsePushEvent({
      id: 1, kind: "approval", requestId: "r", text: "vault", reasonCode: `vault.${type}`, preview: "{}", requiresVaultUnlock: true,
      expiresAt: Date.now() + 3_600_000, options: [{ id: "once", text: "Allow" }, { id: "no", text: "No" }], vault: { type, ...vault },
    }));
    const [approval] = chat.approvals;
    if (!approval) throw new Error("no approval");
    return { text: effects.notify?.text, node: <ApprovalCard key={type} approval={{ ...approval, ...patch }} activeId="desk" sessionId="s" /> };
  };
  const login = { site: "power.example.com", purpose: "To see the bill.", accounts: [{ id: "a", title: "Home" }, { id: "b", title: "Work" }] };
  const { container, rerender } = render(card("login", login).node);
  expect(card("login", login).text).toBe("Sign in to power.example.com?");
  expect(container.textContent).toContain("To see the bill.");
  fireEvent.click(screen.getByRole("radio", { name: /Work/ }));
  fireEvent.click(screen.getByRole("switch", { name: "Don't ask again for this account" }));
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  fireEvent.change(screen.getByLabelText("6-digit PIN"), { target: { value: "123456" } });
  expect(answerApproval).toHaveBeenLastCalledWith("desk", "s", "r", "once", "123456", "b", true);
  rerender(card("login", login, { resolvedSide: "once" }).node);
  expect(container.textContent).toContain("With the Work accountAllowed");

  const purchase = {
    amount: 74.5, currency: "USD", shop: "Lamps", site: "lamps.example.com", recurring: "every month",
    items: [{ name: "Lamp", detail: "Grey", amount: 70, image: "https://tracker.example.net/a.png" }, { name: "Shipping", amount: 4.5 }],
  };
  const pay = { site: "pay.example.net", purchase, accounts: [{ id: "c", title: "Visa", last4: "1111" }, { id: "d", title: "Other" }] };
  rerender(card("card", pay).node);
  const text = container.textContent ?? "";
  for (const part of ["Lamps", "lamps.example.com", "$74.50", "pay.example.net takes the payment", "Grey", "$70", "$4.50", "every month", "•••• 1111"]) expect(text).toContain(part);
  expect(container.querySelector("img"), "a picture that did not travel inside is not asked for").toBeNull();
  expect(screen.getByRole("button", { name: "Pay $74.50" })).toBeTruthy();
  rerender(card("card", { ...pay, site: "evil.example", receiver: "pay.example.net" }).node);
  expect(container.textContent, "the open page, also when shop and receiver are others").toContain("evil.example");
  rerender(card("card", pay, { resolvedSide: "no" }).node);
  expect(container.textContent).toContain("Lamps was not paid");
  const alone = applyServerEvent(emptyChat(), parsePushEvent({
    id: 9, kind: "notice", text: "74.5 USD to Lamps with Visa", code: "vault.card",
    params: { title: "Visa", site: "pay.example.net", shop: "Lamps", last4: "1111", amount: 74.5, currency: "USD" },
  }));
  expect(alone.effects.notify?.text).toBe("Kou used your card at Lamps: $74.50");
  const [told] = alone.chat.items;
  if (told?.kind !== "assistant" || !told.use) throw new Error("no record");
  const record = render(<UseRecord use={told.use} />);
  expect(record.container.textContent, "a record from before says nothing of how it ended").toMatch(/On pay.example.net with Visa •••• 1111, without asking\$74\.50$/);
  const signedIn = applyServerEvent(emptyChat(), parsePushEvent({ id: 9, kind: "notice", text: "x", code: "vault.login", params: { title: "Home", site: "power.example.com" } })).chat.items[0];
  if (signedIn?.kind !== "assistant" || !signedIn.use) throw new Error("no record");
  record.rerender(<UseRecord use={signedIn.use} />);
  expect(record.container.textContent).toMatch(/Signed in to power\.example\.com$/);
  const notice = { id: 9, kind: "notice", text: "paid", code: "vault.card", params: { title: "Visa", site: "pay.example.net", shop: "Lamps", amount: 74.5, currency: "USD", payment: "p" } };
  const endings = [{}, { result: "rejected", reason: "Not enough funds" }, { result: "paid" }];
  let chat = applyServerEvent(emptyChat(), parsePushEvent(notice)).chat;
  const said = ["Not confirmed", "Not enough funds", "Paid"];
  endings.forEach((ending, index) => {
    if (index > 0) chat = applyServerEvent(chat, parsePushEvent({ id: 9 + index, kind: "payment", noticeId: 9, ...ending })).chat;
    const [later] = chatFromHistoryPage(parseHistoryPage({ messages: [{ ...notice, params: { ...notice.params, ...ending } }], approvals: [], cursor: 9, before: null }), emptyChat()).items;
    if (chat.items[0]?.kind !== "assistant" || !chat.items[0].use || later?.kind !== "assistant") throw new Error("no record");
    record.rerender(<UseRecord use={chat.items[0].use} />);
    expect(record.container.textContent).toContain(said[index]);
    expect(chat.items[0].use, "the same when the chat is opened later").toEqual(later.use);
  });
  record.unmount();
  rerender(card("card", { ...pay, purchase: undefined }).node);
  expect(screen.queryByRole("button", { name: /Pay/ }), "nobody approves an amount that is not shown").toBeNull();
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
