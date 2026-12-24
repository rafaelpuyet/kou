// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CallBlock } from "../../src/renderer/src/components/chat/CallBlock";

afterEach(cleanup);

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
  expect(screen.getByText(/^Interrupted/)).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "tea" } });
  expect(dialog.textContent).not.toContain("Coffee");
  expect(dialog.textContent).toContain("Tea");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "menu" } });
  fireEvent.click(screen.getByRole("button", { name: "Menu" }));
  expect(onJumpTo).toHaveBeenCalledWith("e-5");
  expect(screen.queryByRole("region")).toBeNull();
});
