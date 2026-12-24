// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { CallBlock } from "../../src/renderer/src/components/chat/CallBlock";

afterEach(cleanup);

it("searches a past transcript without downloading the recording", () => {
  const turns = ["Coffee", "Tea"].map((text, at) => ({
    text,
    at,
    role: "user",
    tool: "",
    detail: "",
  }));
  render(
    <CallBlock
      activeId="desk"
      item={{
        kind: "call",
        key: "log",
        id: 8,
        at: 1,
        durationSeconds: 11,
        turns,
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
  expect(dialog.textContent).toContain("Coffee");
  expect(screen.getByText(/^Interrupted/)).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "tea" } });
  expect(dialog.textContent).not.toContain("Coffee");
  expect(dialog.textContent).toContain("Tea");
  fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
  expect(screen.queryByRole("region")).toBeNull();
});
