// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatTimeline } from "../../src/renderer/src/components/chat/ChatTimeline";
import { useAppStore } from "../../src/renderer/src/store/app";
import { emptyChat, type InstanceChat } from "../../src/renderer/src/store/chat";
import { useSessionsStore } from "../../src/renderer/src/store/sessions";

const loadEarlier = vi.hoisted(() => vi.fn());

vi.mock("../../src/renderer/src/session/manager", () => ({
  isSessionRunning: () => true,
  loadEarlier,
}));

let timelineHeight = 1200;
let timelineClientHeight = 300;
let frames: FrameRequestCallback[] = [];
const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = [];

class TestResizeObserver {
  callback: ResizeObserverCallback;
  targets: Element[] = [];
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    observers.push({ callback, targets: this.targets });
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  disconnect() {
    this.targets.length = 0;
  }
}

function flushFrames() {
  const pending = frames;
  frames = [];
  for (const callback of pending) callback(0);
}

function resize() {
  for (const observer of observers) observer.callback([], {} as ResizeObserver);
}

function chatWith(name: string, id: number): InstanceChat {
  return {
    ...emptyChat(),
    status: "ready",
    before: 1,
    items: [
      {
        kind: "user",
        key: `e-${id}`,
        id,
        text: `hi ${name}`,
        at: id,
        attachments: [],
      },
      {
        kind: "assistant",
        key: `e-${id + 1}`,
        id: id + 1,
        text: `hello ${name}`,
        at: id + 1,
        attachments: [],
      },
    ],
  };
}

const handlers = {
  activeId: "inst",
  searchQuery: "",
  activeMatchKey: null,
  selectMode: false,
  selectedKeys: new Set<string>(),
  onToggleSelect: vi.fn(),
  onStartCall: vi.fn(),
  onSelectItem: vi.fn(),
  onOpenImage: vi.fn(),
  onReply: vi.fn(),
};

beforeEach(() => {
  timelineHeight = 1200;
  timelineClientHeight = 300;
  frames = [];
  observers.length = 0;
  loadEarlier.mockReset();
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("chat-timeline") ? timelineHeight : 100;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("chat-timeline") ? timelineClientHeight : 100;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    writable: true,
    value: 0,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

afterAll(() => {
  Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollTop");
});

it("lands at the end of a session and keeps following content growth until the user scrolls up", async () => {
  const { container, rerender } = render(
    <ChatTimeline {...handlers} sessionId="s1" chat={chatWith("s1", 1)} />,
  );
  const timeline = container.querySelector(".chat-timeline") as HTMLElement;
  const content = container.querySelector(".chat-reading") as HTMLElement;
  expect(timeline.scrollTop).toBe(1200);
  expect(observers.some((observer) => observer.targets.includes(content))).toBe(true);
  await act(async () => flushFrames());
  expect(timeline.scrollTop).toBe(1200);

  timelineHeight = 1600;
  act(() => resize());
  expect(timeline.scrollTop).toBe(1600);

  timeline.scrollTop = 200;
  fireEvent.scroll(timeline);
  timelineHeight = 1900;
  act(() => resize());
  expect(timeline.scrollTop).toBe(200);

  timelineHeight = 1400;
  rerender(<ChatTimeline {...handlers} sessionId="s2" chat={chatWith("s2", 3)} />);
  expect(timeline.scrollTop).toBe(1400);
  timeline.scrollTop = 0;
  fireEvent.scroll(timeline);
  expect(loadEarlier).not.toHaveBeenCalled();
  await act(async () => flushFrames());
  expect(timeline.scrollTop).toBe(1400);

  timeline.scrollTop = 0;
  fireEvent.scroll(timeline);
  expect(loadEarlier).toHaveBeenCalledWith("inst", "s2");
});

it("names active subagents in the chat working row and keeps another session generic", () => {
  const busy = { ...chatWith("s1", 1), subagents: [{ id: "s-1", name: "Researcher" }, { id: "s-2", name: "Tester" }] };
  const { container, rerender } = render(<ChatTimeline {...handlers} sessionId="s1" chat={busy} />);
  const label = container.querySelector(".chat-working-label");
  expect(label?.textContent).toBe("2 subagents working");
  expect(label?.getAttribute("title")).toBe("Researcher, Tester");

  rerender(<ChatTimeline {...handlers} sessionId="s1" chat={{ ...busy, subagents: [{ id: "s-1", name: "Researcher" }] }} />);
  expect(container.querySelector(".chat-working-label")?.textContent).toBe("1 subagent working");

  rerender(<ChatTimeline {...handlers} sessionId="s2" chat={{ ...chatWith("s2", 3), working: true }} />);
  expect(container.querySelector(".chat-working-label")?.textContent).toBe("Working…");

  rerender(<ChatTimeline {...handlers} sessionId="s2" chat={chatWith("s2", 3)} />);
  expect(container.querySelector(".chat-working")).toBeNull();
});

it("keeps confirmed changes visible outside collapsed tool steps", () => {
  const chat = chatWith("s1", 1);
  const step = { kind: "tool" as const, key: "e-3", id: 3, at: 3, tool: "todo", detail: "list" };
  chat.items.push(
    { ...step, key: "lookup", tool: "search", id: 0 },
    step,
    { ...step, key: "e-4", id: 4, at: 4, outcome: "task-created", detail: "Prepare notes" },
    { ...step, key: "e-5", id: 5, at: 5, outcome: "task-closed", detail: "Prepare notes" },
    { ...step, key: "e-6", id: 6, at: 6, tool: "routine", outcome: "routine-created", detail: "Daily review" },
    { ...step, key: "e-7", id: 7, at: 7, tool: "routine", outcome: "routine-paused", detail: "Daily review" },
  );
  const { container, getByText } = render(<ChatTimeline {...handlers} sessionId="s1" chat={chat} />);
  expect(container.querySelectorAll(".tool-group")).toHaveLength(1);
  expect(container.querySelectorAll(".chat-outcome")).toHaveLength(4);
  for (const label of [
    "Task \"Prepare notes\" created",
    "Task \"Prepare notes\" closed",
    "Routine \"Daily review\" created",
    "Routine \"Daily review\" paused",
  ]) {
    expect(getByText(label).closest(".tool-group")).toBeNull();
  }
});

it("reconnects without a button and offers to link again when the device is no longer allowed", () => {
  useAppStore.setState({
    instances: [{ id: "i1", name: "Casa", baseUrl: "http://192.0.2.5:8788", mode: "remote", createdAt: 1 }],
  });
  const chat = chatWith("s1", 1);
  const { container, rerender, getByRole } = render(<ChatTimeline {...handlers} activeId="i1" sessionId="s1" chat={{ ...chat, status: "offline" }} />);
  expect(container.querySelector(".chat-banner")?.textContent).toBe("Connection lost. Retrying…");
  expect(container.querySelector(".chat-banner button")).toBeNull();

  rerender(<ChatTimeline {...handlers} activeId="i1" sessionId="s1" chat={{ ...chat, items: [], epoch: null, status: "offline" }} />);
  expect(container.querySelector(".chat-banner")).toBeNull();
  expect(container.querySelector(".chat-loading")?.textContent).toBe("No connection to Kou. Retrying…");

  rerender(<ChatTimeline {...handlers} activeId="i1" sessionId="s1" chat={{ ...chat, status: "unpaired" }} />);
  fireEvent.click(getByRole("button", { name: "Link again" }));
  expect(useAppStore.getState()).toMatchObject({
    screen: "onboarding",
    onboardingTarget: "remote",
    linkAddress: "http://192.0.2.5:8788",
  });
});

it("marks where what arrived while away begins until the person leaves or answers", () => {
  const chat = chatWith("s1", 1);
  const view = render(<ChatTimeline {...handlers} sessionId="s1" chat={{ ...chat, status: "loading" }} />);
  const mark = () => view.container.querySelector(".chat-new");
  act(() => useSessionsStore.setState({ arrived: { "inst:s1": 1 } }));
  expect(mark()).toBeNull();
  view.rerender(<ChatTimeline {...handlers} sessionId="s1" chat={chat} />);
  expect(mark()?.nextElementSibling?.textContent).toContain("hello s1");
  const reply = { ...chatWith("again", 3).items[0], key: "e-3" } as InstanceChat["items"][number];
  view.rerender(<ChatTimeline {...handlers} sessionId="s1" chat={{ ...chat, items: [...chat.items, reply] }} />);
  expect(mark()).toBeNull();
  view.rerender(<ChatTimeline {...handlers} sessionId="s2" chat={chatWith("s2", 3)} />);
  view.rerender(<ChatTimeline {...handlers} sessionId="s1" chat={chat} />);
  expect(mark()).toBeNull();
});
