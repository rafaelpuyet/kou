import { describe, expect, it } from "vitest";
import {
  parseHistoryMessage,
  parsePushEvent,
  toEpoch,
  type HandoffInfo,
} from "../../src/renderer/src/api/models";
import { replyPreview, searchMatchKeys } from "../../src/renderer/src/components/chat/helpers";
import {
  handoffKeyMessage,
  handoffMouseButton,
  handoffState,
  mapHandoffPoint,
  wheelDelta,
} from "../../src/renderer/src/lib/handoff";
import {
  applyServerEvent,
  emptyChat,
  historyItem,
  type HandoffItem,
} from "../../src/renderer/src/store/chat";

function info(patch: Partial<HandoffInfo> = {}): HandoffInfo {
  return {
    id: "h1",
    message: "Sign in and approve the prompt",
    expiresAt: 301_000,
    closed: false,
    status: null,
    ...patch,
  };
}

describe("handoff protocol parsing", () => {
  it("parses handoff and handoff-done events", () => {
    const open = parsePushEvent({
      id: 7,
      kind: "handoff",
      at: 1000,
      handoffId: "h1",
      message: "Sign in",
      expiresAt: 301_000,
    });
    expect(open.handoffId).toBe("h1");
    expect(open.message).toBe("Sign in");
    expect(toEpoch(open.expiresAt)).toBe(301_000);

    const done = parsePushEvent({
      id: 8,
      kind: "handoff-done",
      at: 2000,
      handoffId: "h1",
      status: "confirmed",
    });
    expect(done.handoffId).toBe("h1");
    expect(done.handoffStatus).toBe("confirmed");

    const bogus = parsePushEvent({
      id: 9,
      kind: "handoff-done",
      at: 2000,
      handoffId: "h1",
      status: "something",
    });
    expect(bogus.handoffStatus).toBeNull();
  });

  it("parses handoff history rows and maps them to timeline items", () => {
    const message = parseHistoryMessage({
      id: 7,
      role: "assistant",
      kind: "handoff",
      text: "Sign in",
      handoffId: "h1",
      message: "Sign in",
      expiresAt: 301_000,
      closed: true,
      status: "confirmed",
      at: new Date(1000).toISOString(),
    });
    expect(message.handoff).toEqual({
      id: "h1",
      message: "Sign in",
      expiresAt: 301_000,
      closed: true,
      status: "confirmed",
    });
    const item = historyItem(message);
    expect(item).toMatchObject({
      kind: "handoff",
      key: "e-7",
      handoff: { id: "h1", closed: true, status: "confirmed" },
    });
  });

  it("ignores history rows without a handoff id", () => {
    const message = parseHistoryMessage({
      id: 7,
      role: "assistant",
      kind: "handoff",
      text: "Sign in",
      closed: false,
      at: new Date(1000).toISOString(),
    });
    expect(message.handoff).toBeNull();
    expect(historyItem(message)).toBeNull();
  });
});

describe("handoff timeline state", () => {
  it("adds the card, notifies, and closes it when the request finishes", () => {
    const added = applyServerEvent(
      emptyChat(),
      parsePushEvent({
        id: 1,
        kind: "handoff",
        at: 1000,
        handoffId: "h1",
        message: "Finish the login",
        expiresAt: 301_000,
      }),
    );
    expect(added.effects.notify).toEqual({ kind: "handoff", action: true, text: "Finish the login" });
    expect(added.chat.items[0]).toMatchObject({
      kind: "handoff",
      handoff: {
        id: "h1",
        message: "Finish the login",
        expiresAt: 301_000,
        closed: false,
        status: null,
      },
    });

    const closed = applyServerEvent(
      added.chat,
      parsePushEvent({
        id: 2,
        kind: "handoff-done",
        at: 2000,
        handoffId: "h1",
        status: "confirmed",
      }),
    );
    expect(closed.chat.items[0]).toMatchObject({
      kind: "handoff",
      handoff: { closed: true, status: "confirmed" },
    });
  });

  it("keeps the card pending until the server closes it", () => {
    expect(handoffState(info())).toBe("pending");
    expect(handoffState(info({ expiresAt: 1 }))).toBe("pending");
    expect(handoffState(info({ closed: true, status: "confirmed" }))).toBe("confirmed");
    expect(handoffState(info({ closed: true, status: "expired" }))).toBe("expired");
    expect(handoffState(info({ closed: true, status: "cancelled" }))).toBe("cancelled");
    expect(handoffState(info({ closed: true, status: null }))).toBe("expired");
  });

  it("exposes the message to search and reply previews", () => {
    const item: HandoffItem = {
      kind: "handoff",
      key: "e-1",
      id: 1,
      at: 1000,
      handoff: info(),
    };
    expect(replyPreview(item)).toBe("Sign in and approve the prompt");
    expect(searchMatchKeys([item], "approve")).toEqual(["e-1"]);
  });
});

describe("handoff viewer input mapping", () => {
  const stage = { left: 100, top: 50, width: 800, height: 600 };
  const remote = { width: 1280, height: 720 };

  it("maps stage coordinates with letterboxing, clamps outside the page and handles empty sizes", () => {
    expect(mapHandoffPoint(stage, remote, 500, 350)).toEqual({ x: 640, y: 360 });
    expect(mapHandoffPoint(stage, remote, 100, 125)).toEqual({ x: 0, y: 0 });
    expect(mapHandoffPoint(stage, remote, 900, 575)).toEqual({ x: 1279, y: 719 });
    expect(mapHandoffPoint({ left: 0, top: 0, width: 0, height: 0 }, remote, 10, 10)).toEqual({
      x: 0,
      y: 0,
    });
    expect(mapHandoffPoint(stage, { width: 0, height: 0 }, 10, 10)).toEqual({ x: 0, y: 0 });
  });

  it("maps mouse buttons and wheel deltas", () => {
    expect(handoffMouseButton(0)).toBe("left");
    expect(handoffMouseButton(1)).toBe("middle");
    expect(handoffMouseButton(2)).toBe("right");
    expect(wheelDelta(3, 0)).toBe(3);
    expect(wheelDelta(3, 1)).toBe(48);
    expect(wheelDelta(1, 2)).toBe(400);
  });

  it("builds key messages with text only for plain printable key downs", () => {
    const base = {
      key: "a",
      code: "KeyA",
      keyCode: 65,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    };
    expect(handoffKeyMessage(base, "down")).toMatchObject({
      type: "key",
      action: "down",
      key: "a",
      code: "KeyA",
      vk: 65,
      modifiers: 0,
      text: "a",
    });
    expect(handoffKeyMessage(base, "up").text).toBe("");
    expect(handoffKeyMessage({ ...base, ctrlKey: true }, "down")).toMatchObject({
      modifiers: 2,
      text: "",
    });
    expect(handoffKeyMessage({ ...base, key: "A", shiftKey: true }, "down")).toMatchObject({
      modifiers: 8,
      text: "A",
    });
    expect(
      handoffKeyMessage(
        { ...base, key: "@", code: "KeyQ", keyCode: 81, ctrlKey: true, altKey: true },
        "down",
      ),
    ).toMatchObject({ modifiers: 3, text: "@" });
    expect(
      handoffKeyMessage({ ...base, key: "Enter", code: "Enter", keyCode: 13 }, "down").text,
    ).toBe("");
    expect(
      handoffKeyMessage({ ...base, key: "Tab", code: "Tab", keyCode: 9 }, "down"),
    ).toMatchObject({ key: "Tab", vk: 9, text: "" });
  });
});
