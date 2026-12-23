// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QuestionCard } from "../../src/renderer/src/components/chat/QuestionCard";
import type { QuestionItem } from "../../src/renderer/src/store/chat";

const answerQuestion = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock("../../src/renderer/src/session/manager", () => ({
  answerQuestion: (...args: unknown[]) => answerQuestion(...args),
  answerQuestionAudio: vi.fn(),
  apiFor: vi.fn(),
}));

afterEach(cleanup);

it("walks a series one question at a time and sends only after the review", async () => {
  const item = {
    kind: "question",
    id: 7,
    question: {
      id: 7,
      text: "Trip",
      options: [],
      questions: [
        { question: "Which flight?", options: ["11:00", "18:00"] },
        { question: "Which seat?", options: [] },
      ],
      expiresAt: null,
      result: null,
    },
  } as unknown as QuestionItem;
  render(<QuestionCard item={item} activeId="a" sessionId="s" />);
  const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

  expect(screen.queryByText("Which seat?")).toBeNull();
  expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  press("11:00");
  press("Next");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: " Window " } });
  press("Review");
  expect(answerQuestion).not.toHaveBeenCalled();

  press(/Which flight/);
  press("18:00");
  press("Next");
  press("Review");
  press("Send all");
  await waitFor(() =>
    expect(answerQuestion).toHaveBeenCalledWith("a", "s", 7, ["18:00", "Window"]),
  );
});
