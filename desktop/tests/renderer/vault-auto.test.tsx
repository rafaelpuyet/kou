// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseVaultCredential } from "../../src/renderer/src/api/models";
import { AutoUse } from "../../src/renderer/src/components/screens/vault/AutoUse";

afterEach(cleanup);

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

it("lets a card pay alone only with a limit or a list of shops, and always with the PIN", async () => {
  const onSave = vi.fn(async () => true);
  render(<AutoUse credential={parseVaultCredential({ id: "c", title: "Visa", type: "card", last4: "1111" })} busy={false} onSave={onSave} />);
  fireEvent.click(screen.getByRole("radio", { name: "Pay without asking" }));
  fireEvent.change(screen.getByLabelText("Currency"), { target: { value: "CLP" } });
  save();
  expect(screen.getByRole("alert").textContent).toBe("Add at least one shop.");
  fireEvent.click(screen.getByRole("switch", { name: "In any shop" }));
  save();
  expect(screen.getByRole("alert").textContent).toBe("Paying in any shop needs a limit.");
  type("Up to, per purchase", "30.000");
  save();
  expect(screen.getByRole("alert").textContent).toBe("The PIN must be exactly 6 digits.");
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("switch", { name: "In any shop" }));
  type("Shop address", "shop.example.com");
  type("6-digit PIN", "123456");
  save();
  await waitFor(() => expect(onSave).toHaveBeenCalledWith({ currency: "CLP", perPurchase: 30_000, perMonth: null, shops: ["shop.example.com"], spent: 0 }, "123456"));
});

it("shows what is allowed today and goes back to asking without the PIN", () => {
  const onSave = vi.fn(async () => true);
  const auto = { currency: "USD", perPurchase: 30.5, perMonth: 100, shops: null, spent: 12 };
  render(<AutoUse credential={parseVaultCredential({ id: "c", title: "Visa", type: "card", auto })} busy={false} onSave={onSave} />);
  expect(screen.getByLabelText<HTMLInputElement>("Up to, per purchase").value).toBe("30.5");
  expect(screen.getByRole("switch", { name: "In any shop" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("$12 so far this month.")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "Always ask" }));
  save();
  expect(onSave).toHaveBeenCalledWith(null);
});
