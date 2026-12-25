// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DecisionModelManager } from "../../src/renderer/src/components/screens/DecisionModelManager";
import { I18nProvider } from "../../src/renderer/src/i18n";

const api = vi.hoisted(() => ({
  decisionModel: vi.fn(),
  setDecisionModel: vi.fn(),
  models: vi.fn(),
}));

vi.mock("../../src/renderer/src/session/manager", () => ({ apiFor: async () => api }));

afterEach(() => {
  cleanup();
  api.decisionModel.mockReset();
  api.setDecisionModel.mockReset();
  api.models.mockReset();
});

it("picks and saves the global decision model from the models settings", async () => {
  api.decisionModel.mockResolvedValue({ provider: "", model: "" });
  api.models.mockResolvedValue({
    providers: [
      {
        name: "opencode",
        baseURL: "https://opencode.ai/zen/go/v1",
        models: [{ id: "opencode/chat-model", context: null, images: false, reasoning: null }],
      },
      {
        name: "opencode-zen",
        baseURL: "https://opencode.ai/inference/openai/v1",
        models: [],
        decisionModels: ["jev-1.13-free"],
      },
    ],
    levels: ["low", "medium", "high"],
    currentModel: "",
    currentReasoning: "",
  });
  api.setDecisionModel.mockImplementation(async (model: { provider: string; model: string }) => model);

  render(
    <I18nProvider locale="en">
      <DecisionModelManager activeId="desk" />
    </I18nProvider>,
  );

  const trigger = (await waitFor(() => {
    const node = document.querySelector("#settings-decision-model-picker");
    if (!node) throw new Error("missing decision model picker");
    return node;
  })) as HTMLButtonElement;
  fireEvent.click(trigger);
  const option = await screen.findByRole("option", { name: /jev-1\.13-free/ });
  fireEvent.click(option);
  const save = screen.getByRole("button", { name: "Save decision model" }) as HTMLButtonElement;
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.setDecisionModel).toHaveBeenCalledWith({
      provider: "opencode-zen",
      model: "jev-1.13-free",
    }),
  );
});
