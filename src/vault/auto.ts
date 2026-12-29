import type { Page } from "patchright";
import { changeAuto, extractBaseDomain, unlockVault, VaultError } from "./store.js";
import { takePinEntry } from "./state.js";
import type { AutoUse, Credential } from "./types.js";
import type { Purchase } from "./use.js";

/** A payment typed in two steps of the same page counts once. */
export const SAME_PAYMENT_MS = 15 * 60_000;
const READ_TIMEOUT_MS = 5_000;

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

type Spent = NonNullable<AutoUse["spent"]>[number];

/** What a payment takes from the limits. */
const heldOf = (item: Spent): number => item.shown ?? item.amount;

function thisMonth(auto: AutoUse, amountOf: (item: Spent) => number, now = Date.now()): number {
  return (auto.spent ?? []).filter((item) => monthOf(item.at) === monthOf(now)).reduce((sum, item) => sum + amountOf(item), 0);
}

/** What the apps show and edit; the ledger stays inside. */
export function autoSummary(auto: AutoUse): AutoRule & { spent?: number } {
  const { spent: _spent, ...rule } = auto;
  return rule.currency === undefined ? rule : { ...rule, spent: thisMonth(auto, (item) => item.amount) };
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
  if (!(await changeAuto(dataDir, id, ({ type, auto }) => raw === null ? null : { ...auto, ...parseRule(type, raw) }))) {
    throw new VaultError(404, "not_found", "credential not found");
  }
}

export interface Payment {
  purchase: Purchase;
  /** The shop as the browser saw it, never as the agent says. */
  shop: string;
  /** Every site the tab went through and the one that gets the card. */
  path: readonly string[];
  /** The parts of the card that the page asks for. */
  parts: readonly string[];
}

/** A payment already counted, and what was still missing if it is the next step of an earlier one. */
export interface Counted {
  at: number;
  way: string;
  before?: string[];
}

const wayOf = ({ purchase, shop, path }: Payment): string => `${purchase.currency} ${[shop, ...path].join(">")}`;
/** `shown`: the largest amount on the page, which is what the limits are held to. */
function fits(auto: AutoUse, payment: Payment, now: number, shown = payment.purchase.amount): boolean {
  const { purchase, shop } = payment;
  const { currency, perPurchase, perMonth, shops = [] } = auto;
  if (currency === undefined || purchase.currency !== currency || purchase.recurring !== undefined) return false;
  if (shops !== null && !shops.includes(shop)) return false;
  if (typeof perPurchase === "number" && shown > perPurchase) return false;
  if (typeof perMonth !== "number") return true;
  // The step before is this same payment: only the larger of the two counts.
  const step = earlier(auto, payment, now);
  return thisMonth(auto, (item) => item === step ? 0 : heldOf(item), now) + Math.max(shown, step ? heldOf(step) : 0) <= perMonth;
}

/** The earlier step of this same payment, when the page only asks for what was missing there. */
const earlier = (auto: AutoUse, payment: Payment, now: number) =>
  auto.spent?.find((item) => item.left !== undefined && item.way === wayOf(payment) && item.amount === payment.purchase.amount
    && now - item.at < SAME_PAYMENT_MS && payment.parts.every((part) => item.left?.includes(part)));

/** The amount the limits are held to when this payment needs nobody, or null when the person decides. The page has to confirm it if there is a limit. */
export async function paysAlone({ auto }: Credential, payment: Payment, page: Page, now = Date.now()): Promise<number | null> {
  if (auto === undefined || !fits(auto, payment, now)) return null;
  if (typeof auto.perPurchase !== "number" && typeof auto.perMonth !== "number") return payment.purchase.amount;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("the page does not answer")), READ_TIMEOUT_MS); });
  try {
    const texts = await Promise.race([late, Promise.all(page.frames().map((frame) => frame.evaluate(() => document.body?.innerText ?? "")))]);
    const shown = largestShown(texts.join("\n"), payment.purchase.amount, payment.purchase.currency);
    return shown !== null && fits(auto, payment, now, shown) ? shown : null;
  } catch {
    // A part that cannot be read could say another total.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Counts it before anything is typed; null when it no longer fits. */
export async function reservePayment(dataDir: string, id: string, payment: Payment, shown: number, now = Date.now()): Promise<Counted | null> {
  let counted: Counted | null = null;
  await changeAuto(dataDir, id, ({ auto }) => {
    if (auto === undefined || !fits(auto, payment, now, shown)) return undefined;
    const step = earlier(auto, payment, now);
    const way = wayOf(payment);
    const { amount } = payment.purchase;
    const held = Math.max(shown, step ? heldOf(step) : 0);
    counted = { at: step?.at ?? now, way, ...(step?.left !== undefined ? { before: step.left } : {}) };
    // Older months no longer count towards anything.
    const spent = (auto.spent ?? []).filter((item) => item !== step && (monthOf(item.at) === monthOf(now) || item.left !== undefined));
    return { ...auto, spent: [...spent, { at: counted.at, way, amount, ...(held !== amount ? { shown: held } : {}) }] };
  });
  return counted;
}

/** What became of a counted payment that did not fill the whole card: the parts still to be asked for, or null if nothing was typed. */
export async function settlePayment(dataDir: string, id: string, { at, way, before }: Counted, missing: string[] | null): Promise<void> {
  // What an earlier step filled is not missing, whatever this page shows.
  const left = missing === null ? before : missing.filter((part) => before?.includes(part) ?? true);
  await changeAuto(dataDir, id, ({ auto }) => auto && {
    ...auto,
    spent: (auto.spent ?? []).flatMap((item) => item.at !== at || item.way !== way ? [item] : left === undefined ? [] : [{ ...item, left }]),
  });
}

const NUMBER = String.raw`\d(?:[\d.,'’\u00a0\u202f]| (?=\d{3}(?!\d)))*\d|\d`;
/** Written like money although nothing says so; a number with a dash after it is an identity one. */
const LOOSE = /(?<![\d.,])(?:\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+[.,]\d{2})(?![\d-]|[.,]\d)/g;

function amountOf(raw: string, decimals: number): number {
  const text = raw.replace(/['’\s]/g, "");
  const [, whole = text, cents = ""] = /^(.*)[.,](\d{1,2})$/.exec(text) ?? [];
  // A currency without cents that shows them is another currency.
  if (cents !== "" && decimals === 0) return Number.POSITIVE_INFINITY;
  return Number(`${whole.replace(/[.,]/g, "")}.${cents || "0"}`);
}

function signOf(currency: string, currencyDisplay: "symbol" | "narrowSymbol"): string {
  // International English says US$ and MX$; a bare $ is only the narrow sign.
  const parts = new Intl.NumberFormat("en-001", { style: "currency", currency, currencyDisplay }).formatToParts(1);
  return parts.find((part) => part.type === "currency")?.value ?? "";
}

/** The largest amount of money on the page, or null when the page does not show `amount` or speaks of another currency.
 * A sign that several currencies share, such as $, is taken for the one the person set. */
export function largestShown(text: string, amount: number, currency: string): number | null {
  const others = Intl.supportedValuesOf("currency").filter((code) => code !== currency);
  if (new RegExp(`(?<![A-Z])(?:${others.join("|")})(?![A-Z])`).test(text)) return null;
  const signs = new Set(text.match(/(?:[A-Z]{1,2})?\p{Sc}/gu) ?? []);
  const own = new Set([signOf(currency, "symbol"), `${currency.slice(0, 2)}$`, signOf(currency, "narrowSymbol")]);
  if (signs.size > 1 || [...signs].some((sign) => !own.has(sign))) return null;
  const decimals = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const mark = String.raw`(?:\p{Sc}|${currency})`;
  // Apart, so that a sign between two numbers counts for both.
  const marked = [`${mark}\\s*(${NUMBER})`, `(${NUMBER})\\s*${mark}`]
    .flatMap((shape) => [...text.matchAll(new RegExp(shape, "gu"))].map((match) => amountOf(match[1] ?? "", decimals)));
  const loose = (text.match(LOOSE) ?? []).map((raw) => amountOf(raw, 2));
  const all = [...marked, ...loose];
  return all.includes(amount) && all.every(Number.isFinite) ? Math.max(...all) : null;
}
