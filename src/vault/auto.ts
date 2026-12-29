import type { Page } from "patchright";
import { changeCredential, extractBaseDomain, unlockVault, VaultError } from "./store.js";
import { takePinEntry } from "./state.js";
import type { AutoUse, Credential } from "./types.js";
import type { Purchase } from "./use.js";

/** A payment typed in two steps of the same page counts once. */
const SAME_PAYMENT_MS = 15 * 60_000;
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
const approved = (auto: AutoUse, payment: Payment): boolean => auto.routes?.includes(wayOf(payment)) === true;

function allows(auto: AutoUse, payment: Payment): boolean {
  const { purchase, shop, path } = payment;
  const { currency, perPurchase = null, shops = [] } = auto;
  if (currency === undefined || purchase.currency !== currency || purchase.recurring !== undefined) return false;
  if (perPurchase !== null && purchase.amount > perPurchase) return false;
  return shops === null || (shops.includes(shop) && (path.every((site) => site === shop) || approved(auto, payment)));
}

/** The earlier step of this same payment, when the page only asks for what was missing there. */
const earlier = (auto: AutoUse, payment: Payment, now: number) =>
  auto.spent?.find((item) => item.left !== undefined && item.way === wayOf(payment) && item.amount === payment.purchase.amount
    && now - item.at < SAME_PAYMENT_MS && payment.parts.every((part) => item.left?.includes(part)));

const fits = (auto: AutoUse, payment: Payment, now: number): boolean =>
  allows(auto, payment) && (typeof auto.perMonth !== "number" || earlier(auto, payment, now) !== undefined
    || spentThisMonth(auto, now) + payment.purchase.amount <= auto.perMonth);

/** Whether this payment needs nobody. Anything unclear asks. */
export async function paysAlone({ auto }: Credential, payment: Payment, page: Page, now = Date.now()): Promise<boolean> {
  if (auto === undefined || !fits(auto, payment, now)) return false;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("the page does not answer")), READ_TIMEOUT_MS); });
  try {
    const texts = await Promise.race([late, Promise.all(page.frames().map((frame) => frame.evaluate(() => document.body?.innerText ?? "")))]);
    return showsTotal(texts.join("\n"), payment.purchase.amount, payment.purchase.currency, approved(auto, payment));
  } catch {
    // A part that cannot be read could say another total.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Counts it before anything is typed; null when it no longer fits. */
export async function reservePayment(dataDir: string, id: string, payment: Payment, now = Date.now()): Promise<Counted | null> {
  let counted: Counted | null = null;
  await changeCredential(dataDir, id, (credential) => {
    const { auto } = credential;
    if (auto === undefined || !fits(auto, payment, now)) return null;
    const step = earlier(auto, payment, now);
    const way = wayOf(payment);
    counted = { at: step?.at ?? now, way, ...(step?.left !== undefined ? { before: step.left } : {}) };
    // Older months no longer count towards anything.
    const spent = (auto.spent ?? []).filter((item) => item !== step && (monthOf(item.at) === monthOf(now) || item.left !== undefined));
    return { ...credential, auto: { ...auto, spent: [...spent, { at: counted.at, way, amount: payment.purchase.amount }] } };
  });
  return counted;
}

/** What became of a counted payment that did not fill the whole card: the parts still to be asked for, or null if nothing was typed. */
export async function settlePayment(dataDir: string, id: string, { at, way, before }: Counted, missing: string[] | null): Promise<void> {
  // What an earlier step filled is not missing, whatever this page shows.
  const left = missing === null ? before : missing.filter((part) => before?.includes(part) ?? true);
  await changeCredential(dataDir, id, (credential) => credential.auto === undefined ? null : {
    ...credential,
    auto: {
      ...credential.auto,
      spent: (credential.auto.spent ?? []).flatMap((item) => item.at !== at || item.way !== way ? [item] : left === undefined ? [] : [{ ...item, left }]),
    },
  });
}

/** The person approved paying this shop, by this way and in this currency: from now on it is known. */
export async function rememberRoute(dataDir: string, id: string, payment: Payment): Promise<void> {
  await changeCredential(dataDir, id, (credential) =>
    credential.auto === undefined || credential.type !== "card" || approved(credential.auto, payment) ? null
      : { ...credential, auto: { ...credential.auto, routes: [...(credential.auto.routes ?? []), wayOf(payment)] } });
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

/** The page must show that total and no larger amount of money, and speak of one currency only. A sign that several
 * currencies share, such as $, is not enough unless the page writes the code or the person already paid here (`known`). */
export function showsTotal(text: string, amount: number, currency: string, known: boolean): boolean {
  const others = Intl.supportedValuesOf("currency").filter((code) => code !== currency);
  if (new RegExp(`(?<![A-Z])(?:${others.join("|")})(?![A-Z])`).test(text)) return false;
  const signs = new Set(text.match(/(?:[A-Z]{1,2})?\p{Sc}/gu) ?? []);
  const named = known || new RegExp(`(?<![A-Z])${currency}(?![A-Z])`).test(text);
  const own = new Set([signOf(currency, "symbol"), `${currency.slice(0, 2)}$`, ...(named ? [signOf(currency, "narrowSymbol")] : [])]);
  if (signs.size > 1 || [...signs].some((sign) => !own.has(sign))) return false;
  const decimals = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const mark = String.raw`(?:\p{Sc}|${currency})`;
  // Apart, so that a sign between two numbers counts for both.
  const marked = [`${mark}\\s*(${NUMBER})`, `(${NUMBER})\\s*${mark}`]
    .flatMap((shape) => [...text.matchAll(new RegExp(shape, "gu"))].map((match) => amountOf(match[1] ?? "", decimals)));
  const loose = (text.match(LOOSE) ?? []).map((raw) => amountOf(raw, 2));
  return marked.includes(amount) && Math.max(...marked, ...loose) === amount;
}
