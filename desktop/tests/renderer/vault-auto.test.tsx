// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseVaultCredential } from "../../src/renderer/src/api/models";
import { AutoUse } from "../../src/renderer/src/components/screens/vault/AutoUse";
import { CredentialForm } from "../../src/renderer/src/components/screens/vault/CredentialForm";

afterEach(cleanup);

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

it("lets a card pay alone only with a limit or a list of shops", () => {
  const onSave = vi.fn();
  render(<AutoUse credential={parseVaultCredential({ id: "c", title: "Visa", type: "card", last4: "1111" })} busy={false} onSave={onSave} />);
  fireEvent.click(screen.getByRole("radio", { name: "Pay without asking" }));
  fireEvent.change(screen.getByLabelText("Currency"), { target: { value: "CLP" } });
  save();
  expect(screen.getByRole("alert").textContent).toBe("Add at least one shop.");
  fireEvent.click(screen.getByRole("switch", { name: "In any shop" }));
  save();
  expect(screen.getByRole("alert").textContent).toBe("Paying in any shop needs a limit.");
  type("Up to, per purchase", "30.000");
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("switch", { name: "In any shop" }));
  type("Shop address", "shop.example.com");
  save();
  expect(onSave).toHaveBeenCalledWith({ currency: "CLP", perPurchase: 30_000, perMonth: null, shops: ["shop.example.com"], spent: 0 });
});

it("shows what is allowed today and goes back to asking", () => {
  const onSave = vi.fn();
  const auto = { currency: "USD", perPurchase: 30.5, perMonth: 100, shops: null, spent: 12 };
  render(<AutoUse credential={parseVaultCredential({ id: "c", title: "Visa", type: "card", auto })} busy={false} onSave={onSave} />);
  expect(screen.getByLabelText<HTMLInputElement>("Up to, per purchase").value).toBe("30.5");
  expect(screen.getByRole("switch", { name: "In any shop" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("$12 so far this month.")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "Always ask" }));
  save();
  expect(onSave).toHaveBeenCalledWith(null);
});

it("writes a card as it is printed and refuses one that cannot be right", () => {
  const onSave = vi.fn();
  render(<CredentialForm type="card" busy={false} onSave={onSave} onCancel={vi.fn()} />);
  const fields = { number: screen.getByLabelText("Card number"), expiry: screen.getByLabelText(/^Expiry/), cvv: screen.getByLabelText("CVV") };
  const write = (name: keyof typeof fields, value: string) => fireEvent.change(fields[name], { target: { value } });
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const shown = (name: keyof typeof fields) => (fields[name] as HTMLInputElement).value;
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Visa" } });
  write("number", "4111111111111112");
  expect(shown("number")).toBe("4111 1111 1111 1112");
  for (const [typed, expected] of [["5", "05"], ["123", "12/3"], ["1/27", "01/27"], ["05/2099", "05/99"], ["0120", "01/20"]] as const) {
    write("expiry", typed);
    expect(shown("expiry")).toBe(expected);
  }
  write("cvv", "123");
  save();
  expect(screen.getByRole("alert").textContent).toMatch(/number is not right/);
  write("number", "378282246310005");
  expect(shown("number")).toBe("3782 822463 10005");
  save();
  expect(screen.getByRole("alert").textContent).toMatch(/expired/);
  expect(onSave).not.toHaveBeenCalled();
  write("expiry", "0599");
  save();
  expect(onSave).toHaveBeenCalledWith({ type: "card", title: "Visa", number: "3782 822463 10005", expiry: "05/99", cvv: "123" });
});
