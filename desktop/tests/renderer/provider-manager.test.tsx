// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderManager } from "../../src/renderer/src/screens/ProviderManager";

const { apiFor } = vi.hoisted(() => ({ apiFor: vi.fn() }));
vi.mock("../../src/renderer/src/session/manager", async (original) => ({ ...(await original<object>()), apiFor }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const linked = { provider: "custom", name: "Local test", baseUrl: "http://127.0.0.1:12345/v1", model: "" };
const profile = (provider: string, model: string) => ({ id: "default", name: "Default", primary: { provider, model, reasoning: "provider-default", contextWindow: null }, fallback: null });

it.each([
  ["no profile points anywhere yet", profile("", ""), linked, "Local test"],
  ["the profile still uses the previous one", profile("oc-go", "a-model"), linked, "Local test"],
  ["the profile moved on from a provider with a model", profile("oc-go", "a-model"), { ...linked, model: "old" }, "OpenCode Goa-model"],
])("shows the provider in use when %s", async (_case, current, config, expected) => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  apiFor.mockResolvedValue({ modelProfiles: async () => [current] });
  vi.stubGlobal("kou", { host: { providers: async () => [], config: async () => config } });
  const { container, getByRole } = render(<ProviderManager id="local" refresh={() => undefined} />);
  fireEvent.click(getByRole("button"));
  await waitFor(() => expect(container.querySelector('.provider-saved [aria-current="true"]')?.textContent).toContain(expected));
  expect(container.querySelectorAll('.provider-saved [aria-current="true"]')).toHaveLength(1);
});
