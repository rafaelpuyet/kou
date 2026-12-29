import type { Page } from "patchright";
import { changeCredential, extractBaseDomain, unlockVault, VaultError } from "./store.js";
import { takePinEntry } from "./state.js";
import type { AutoUse, Credential } from "./types.js";
import type { Purchase } from "./use.js";

/** A payment typed in two steps of the same page counts once. */
const SAME_PAYMENT_MS = 15 * 60_000;

export interface AutoRule {
  currency?: string;
  perPurchase?: number | null;
  perMonth?: number | null;
  shops?: string[] | null;
}

const monthOf = (at: number): string => {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth()}`;
};

export function spentThisMonth(auto: AutoUse, now = Date.now()): number {
  return (auto.spent ?? []).filter((item) => monthOf(item.at) === monthOf(now)).reduce((sum, item) => sum + item.amount, 0);
}

/** What the apps show and edit; the ledger stays inside. */
export function autoSummary(auto: AutoUse): AutoRule & { spent?: number } {
  const { routes: _routes, spent: _spent, ...rule } = auto;
  return rule.currency === undefined ? rule : { ...rule, spent: spentThisMonth(auto) };
}

const invalid = (message: string): VaultError => new VaultError(400, "invalid_field", message);

function limit(value: unknown, name: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw invalid(`${name} must be a positive number`);
  return value;
}

export function parseRule(type: Credential["type"], raw: unknown): AutoRule {
  if (type === "login") return {};
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const currency = body["currency"];
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) throw invalid("currency must be a three letter code");
  const perPurchase = limit(body["perPurchase"], "perPurchase");
  const perMonth = limit(body["perMonth"], "perMonth");
  const shops = body["shops"] === null ? null : Array.isArray(body["shops"]) ? [...new Set(body["shops"].map((shop) => {
    const site = typeof shop === "string" ? extractBaseDomain(shop) : "";
    if (site === "") throw invalid("invalid shop: use a host like example.com");
    return site;
  }))] : [];
  if (shops === null && perPurchase === null && perMonth === null) throw invalid("any shop needs a limit");
  return { currency, perPurchase, perMonth, shops };
}

/** Marks a saved account or card as usable without asking, or as asking again. Turning it on or changing it takes the PIN. */
export async function setAuto(dataDir: string, id: string, raw: unknown, pin?: unknown): Promise<void> {
  if (raw !== null) {
    await unlockVault(dataDir, pin as string);
    // This entry changed a setting: it approves nothing else.
    takePinEntry(dataDir, 0);
  }
  if (!(await changeCredential(dataDir, id, ({ auto, ...credential }) =>
    raw === null ? credential : { ...credential, auto: { ...auto, ...parseRule(credential.type, raw) } }))) {
    throw new VaultError(404, "not_found", "credential not found");
  }
}

export interface Payment {
  purchase: Purchase;
  /** The shop as the browser saw it, never as the agent says. */
  shop: string;
  /** Every site the tab went through and the one that gets the card: a stranger in between makes it another way. */
  path: readonly string[];
}

const routeOf = ({ shop, path }: Payment): string => [shop, ...path].join(">");
const stayed = ({ shop, path }: Payment): boolean => path.every((site) => site === shop);

function withinRule(auto: AutoUse, payment: Payment, now: number): boolean {
  const { purchase, shop } = payment;
  const { currency, perPurchase = null, perMonth = null, shops = [] } = auto;
  if (currency === undefined || purchase.currency !== currency || purchase.recurring !== undefined) return false;
  if (perPurchase !== null && purchase.amount > perPurchase) return false;
  if (shops !== null && !(shops.includes(shop) && (stayed(payment) || auto.routes?.includes(routeOf(payment))))) return false;
  return perMonth === null || spentThisMonth(auto, now) + purchase.amount <= perMonth;
}

const opened = (auto: AutoUse, { purchase, shop }: Payment, now: number) =>
  auto.spent?.find((item) => item.unfinished === true && item.shop === shop && item.amount === purchase.amount && now - item.at < SAME_PAYMENT_MS);

/** Whether this payment needs nobody. Anything unclear asks. */
export async function paysAlone(credential: Credential, payment: Payment, page: Page, now = Date.now()): Promise<boolean> {
  const { auto } = credential;
  if (auto === undefined || (opened(auto, payment, now) === undefined && !withinRule(auto, payment, now))) return false;
  const texts = await Promise.all(page.frames().map((frame) => frame.evaluate(() => document.body.innerText).catch(() => "")));
  return showsTotal(texts.join("\n"), payment.purchase.amount, payment.purchase.currency);
}

/** Counts it before anything is typed; null when it no longer fits, and `again` when it is the next step of one already counted. */
export async function reservePayment(dataDir: string, id: string, payment: Payment, now = Date.now()): Promise<{ again: boolean } | null> {
  let again = false;
  const fits = await changeCredential(dataDir, id, (credential) => {
    const { auto } = credential;
    if (auto === undefined) return null;
    const open = opened(auto, payment, now);
    if (open === undefined && !withinRule(auto, payment, now)) return null;
    again = open !== undefined;
    // Older months no longer count towards anything.
    const spent = (auto.spent ?? []).filter((item) => item !== open && monthOf(item.at) === monthOf(now));
    return { ...credential, auto: { ...auto, spent: [...spent, { at: now, shop: payment.shop, amount: payment.purchase.amount }] } };
  });
  return fits ? { again } : null;
}

/** What became of a counted payment: nothing was typed, or part of the card is still to be asked for. */
export async function settlePayment(dataDir: string, id: string, payment: Payment, state: "cancelled" | "unfinished"): Promise<void> {
  await changeCredential(dataDir, id, (credential) => {
    const spent = [...(credential.auto?.spent ?? [])];
    const index = spent.map((item) => item.shop === payment.shop && item.amount === payment.purchase.amount).lastIndexOf(true);
    const item = spent[index];
    if (credential.auto === undefined || item === undefined) return null;
    spent.splice(index, 1, ...(state === "cancelled" ? [] : [{ ...item, unfinished: true as const }]));
    return { ...credential, auto: { ...credential.auto, spent } };
  });
}

/** The person approved paying this shop by this way: from now on it counts as the shop. */
export async function rememberRoute(dataDir: string, id: string, payment: Payment): Promise<void> {
  if (stayed(payment)) return;
  await changeCredential(dataDir, id, (credential) =>
    credential.auto === undefined || credential.type !== "card" ? null
      : { ...credential, auto: { ...credential.auto, routes: [...new Set([...(credential.auto.routes ?? []), routeOf(payment)])] } });
}

const NUMBER = String.raw`\d[\d.,'’\u00a0\u202f]*\d|\d`;

function amountOf(raw: string, decimals: number): number {
  const text = raw.replace(/['’\s]/g, "");
  const [, whole = text, cents = ""] = /^(.*)[.,](\d{1,2})$/.exec(text) ?? [];
  // A currency without cents that shows them is another currency.
  if (cents !== "" && decimals === 0) return Number.POSITIVE_INFINITY;
  return Number(`${whole.replace(/[.,]/g, "")}.${cents || "0"}`);
}

/** The page must show that total and no larger amount of money, and speak of one currency only. */
export function showsTotal(text: string, amount: number, currency: string): boolean {
  const others = Intl.supportedValuesOf("currency").filter((code) => code !== currency);
  if (new RegExp(`(?<![A-Z])(?:${others.join("|")})(?![A-Z])`).test(text)) return false;
  const signs = new Set(text.match(/(?:[A-Z]{1,2})?\p{Sc}/gu) ?? []);
  const own = new Set(["$", `${currency.slice(0, 2)}$`, ...["narrowSymbol", "symbol"].map((currencyDisplay) =>
    new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay } as Intl.NumberFormatOptions).formatToParts(1).find((part) => part.type === "currency")?.value ?? "")]);
  if (signs.size > 1 || [...signs].some((sign) => !own.has(sign))) return false;
  const decimals = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const mark = String.raw`(?:\p{Sc}|${currency})`;
  const shown = [...text.matchAll(new RegExp(`${mark}\\s*(${NUMBER})|(${NUMBER})\\s*${mark}`, "gu"))]
    .map((match) => amountOf(match[1] ?? match[2] ?? "", decimals));
  return shown.includes(amount) && Math.max(...shown) === amount;
}
