// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CallBlock } from "../../src/renderer/src/components/chat/CallBlock";
import { placeTurns } from "../../src/renderer/src/lib/call/timeline";

const callAudio = vi.hoisted(() => vi.fn(async () => new Blob(["recording"])));
vi.mock("../../src/renderer/src/session/manager", async (original) => ({
  ...(await original<object>()),
  apiFor: async () => ({ callAudio }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const turn = (role: string, text: string, at: number) => ({ role, text, at, tool: "", detail: "" });

it("searches a past transcript and jumps to what was sent, without downloading the recording", () => {
  const turns = ["Coffee", "Tea"].map((text, at) => ({
    text,
    at,
    role: "user",
    tool: "",
    detail: "",
  }));
  const onJumpTo = vi.fn();
  render(
    <CallBlock
      activeId="desk"
      sessionId="agenda"
      onJumpTo={onJumpTo}
      item={{
        kind: "call",
        key: "log",
        id: 8,
        at: 1,
        durationSeconds: 11,
        startedAt: 0,
        turns,
        items: [{ id: 5, kind: "view", at: 0.5, title: "Menu" }],
        callId: "",
        audio: "",
        ending: "interrupted",
        originKind: "",
        originTitle: "",
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Call ·/ }));
  const dialog = screen.getByRole("region");
  expect(dialog.textContent).toMatch(/Coffee.*Menu.*Tea/);
  expect(dialog.textContent).toContain("Interrupted");
  expect(dialog.textContent).toContain("This call has no recording.");
  fireEvent.click(screen.getByRole("button", { name: "Search transcript" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "tea" } });
  expect(dialog.textContent).not.toContain("Coffee");
  expect(dialog.textContent).toContain("Tea");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "menu" } });
  fireEvent.click(screen.getByRole("button", { name: "Menu" }));
  expect(onJumpTo).toHaveBeenCalledWith("e-5");
  expect(screen.queryByRole("region")).toBeNull();
});

it("plays a past call from the line that is clicked", async () => {
  const started: number[] = [];
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    started.push(this.currentTime);
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  URL.createObjectURL = () => "blob:recording";
  URL.revokeObjectURL = () => undefined;
  render(
    <CallBlock
      activeId="desk"
      sessionId="agenda"
      item={{
        kind: "call",
        key: "log",
        id: 8,
        at: 31_000,
        durationSeconds: 30,
        startedAt: 1_000,
        turns: [turn("user", "Coffee?", 4_000), turn("assistant", "At nine.", 5_000), turn("assistant", "Bring a cup.", 21_000)],
        items: [],
        callId: "call-1",
        audio: "ready",
        ending: "hangup",
        originKind: "",
        originTitle: "",
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Call ·/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Play recording" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: /Bring a cup/ }));
  await waitFor(() => expect(started).toHaveLength(1));
  expect(started[0]).toBeGreaterThan(19);
  expect(started[0]).toBeLessThan(22);
  expect(callAudio).toHaveBeenCalledTimes(1);
  const saveAs = vi.fn(async () => true);
  vi.stubGlobal("kou", { files: { saveAs } });
  fireEvent.click(screen.getByRole("button", { name: "Download recording" }));
  await waitFor(() => expect(saveAs).toHaveBeenCalledTimes(1));
  expect(callAudio).toHaveBeenLastCalledWith("call-1", true);
  vi.unstubAllGlobals();
});

it("finds in the recording when each line is heard, not when its text was ready", () => {
  const heard = (...spans: [number, number][]) =>
    Float32Array.from({ length: 400 }, (_, index) => (spans.some(([from, to]) => index / 20 >= from && index / 20 < to) ? 0.8 : 0.01));
  const spans = placeTurns(
    [turn("user", "What time is it?", 4_500), turn("assistant", "Nine.", 5_000), turn("assistant", "You are late today.", 5_001), turn("user", "Thanks", 16_000), turn("assistant", "Never heard", 17_000)],
    0,
    [heard([1, 2], [2.5, 3], [14, 14.5]), heard([6, 6.5], [7, 9])],
  );
  const starts = spans.map((span) => Math.round(span.start * 10) / 10);
  expect(starts.slice(0, 4)).toEqual([1, 6, 7, 14]);
  expect(spans[1]?.end).toBeCloseTo(6.5);
  expect(spans[4]?.end).toBe(spans[4]?.start);
});
