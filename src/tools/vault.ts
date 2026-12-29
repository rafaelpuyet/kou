// Credential tool: the agent lists and fills credentials without ever seeing a secret.
// Every fill stops at a human approval before anything is typed.
import { randomUUID } from "node:crypto";
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { type PaymentResult, PaymentResultSchema } from "@kou/protocol";
import { z } from "zod";
import type { FieldClassifier } from "../vault/detector.js";
import { typeIntoField, valueForField } from "../vault/inject.js";
import { locateFields } from "../vault/locate.js";
import { changeAuto, extractBaseDomain, getCredential, loadVault, loginsForSite, opensAlone, vaultAccess, vaultLockedMessage } from "../vault/store.js";
import type { Credential } from "../vault/types.js";
import { type Payment, SAME_PAYMENT_MS, paysAlone, reservePayment, settlePayment } from "../vault/auto.js";
import { describeUse, shopOf, type Purchase } from "../vault/use.js";
import { browserRunKey } from "./browser/browser.js";
import { gated } from "./context/context.js";
import type { ToolContext } from "./context/context.js";
import type { BrowserSession } from "./browser/browser.js";

const NO_PIN = "the vault has no PIN yet; the person has to create one in Settings";
const NEXT = "This `payment` id works once. When the page confirms or rejects the charge, mark it with `result`: until then the person sees it as not confirmed.";
const LOAD_TIMEOUT_MS = 15_000;
const FRAMES_TIMEOUT_MS = 5_000;

const PURCHASE = z.object({
  amount: z.number().positive().finite().describe("Total to pay now"),
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO code, such as CLP"),
  shop: z.string().max(80).optional().describe("Name of the shop"),
  site: z.string().max(120).optional().describe("The shop's domain, when the open page belongs to a payment service"),
  recurring: z.string().max(100).optional().describe("Only if it charges again: when, in the person's language"),
  items: z.array(z.object({
    name: z.string().max(120),
    detail: z.string().max(120).optional().describe("Size, colour, date, quantity"),
    amount: z.number().finite().optional(),
    image: z.string().max(2_000).optional().describe("Address of its picture, as seen in the shop"),
  })).max(20).optional().describe("Each product and extra charge, such as shipping"),
});

type Fill = { credentialId?: string; purpose?: string; purchase?: Purchase };
type Result = { payment?: string; result?: PaymentResult; reason?: string };

/** A card typed in part, whose missing fields the page may ask for in a next step. */
interface Started {
  payment: string;
  key: string;
  left: string[];
  card: string;
  at: number;
}
/** Of each browser, by tab owner: the tool itself is built again for every run. */
const startedIn = new WeakMap<BrowserSession, Map<string, Started>>();

export function createVaultTool(ctx: ToolContext, session: BrowserSession): Tool {
  return tool({
    description:
      "Signs in or pays on the browser's current page with a credential the person saved, without showing you its " +
      "values. First open the site's sign-in or payment page with `browser`. `list` returns id, title and type of " +
      "each credential, and `usableHere` for the current page. `fill` (credentialId) asks the person to approve, " +
      "unless they allowed that one to be used without asking, and types it into the page's fields. An account works only on the site it was saved for; a card " +
      "works on any payment page and needs `purchase`, because the person decides on that amount. The person may pick another " +
      "saved account or card, and the result says which with `used`. Every approval takes their PIN, so a locked vault is normal: call `fill` anyway. The result says which fields " +
      "were `filled` and which are `missing`. It never submits: press the button yourself and check the result. Filling a card returns a `payment` id: once the page confirms or rejects the charge, mark it with `result`, only one time.",
    inputSchema: zodSchema(
      z.object({
        action: z.enum(["list", "fill", "result"]),
        credentialId: z.string().optional().describe("Credential id from `list` (required for 'fill')"),
        purpose: z.string().max(120).optional().describe("For an account: what you will do there, as a short sentence in the person's language, such as 'To see how much you owe this month.'"),
        purchase: PURCHASE.optional().describe("Required to fill a card: what is being paid, exactly as the page shows it"),
        payment: z.string().max(40).optional().describe("For `result`: the `payment` that filling the card returned"),
        result: PaymentResultSchema.optional().describe("For `result`: `paid` only if the page confirms the charge, `rejected` if it says that it was not charged. If the page does not make it clear, do not call it yet"),
        reason: z.string().max(120).optional().describe("For `result`, when it was rejected: what the page said, short and in the person's language"),
      }),
    ),
    execute: async (input: Fill & Result & { action: "list" | "fill" | "result" }) =>
      input.action === "list"
        ? gated("vault", ctx, { action: "list" }, () => list(ctx, session))
        : input.action === "result"
          ? gated("vault", ctx, { action: "result" }, () => tellResult(ctx, session, input))
          : await fill(ctx, session, input),
  });
}

function tellResult(ctx: ToolContext, session: BrowserSession, { payment, result, reason }: Result): Promise<unknown> {
  if (payment === undefined || result === undefined) throw new Error("vault 'result' requires payment and result");
  const started = startedIn.get(session);
  for (const [tab, step] of started ?? []) if (step.payment === payment) started?.delete(tab);
  const settled = ctx.settledPayment?.(payment, result, result === "rejected" ? reason?.trim() || undefined : undefined) ?? "missing";
  return Promise.resolve(settled === "marked" ? { status: "marked" }
    : { error: `${settled === "already" ? "that payment was already marked" : "that payment is not in the chat"}; tell the person how it ended yourself` });
}

/** Only the identity crosses the tool boundary: the saved domain stays sealed. */
async function list(ctx: ToolContext, session: BrowserSession): Promise<unknown> {
  const { state } = await vaultAccess(ctx.dataDir);
  if (state === "unconfigured") return { credentials: [], error: NO_PIN };
  const saved = (await loadVault(ctx.dataDir)).map(({ id, title, type }) => ({ id, title, type }));
  const page = extractBaseDomain(session.openUrl(browserRunKey(ctx.agentId)));
  const where = page === "" ? {} : { page };
  if (state === "locked") {
    return {
      ...where,
      locked: true,
      credentials: saved,
      note: "The vault is locked, which is normal. Open the site's page, choose by title and call fill: the person is asked for the PIN in the approval.",
    };
  }
  const here = await loginsForSite(ctx.dataDir, page);
  const credentials = saved.map((item) => ({ ...item, usableHere: item.type === "card" ? page !== "" : here.has(item.id) }));
  const order = (item: (typeof credentials)[number]): number => (item.usableHere ? (item.type === "login" ? 0 : 1) : 2);
  return {
    ...where,
    credentials: credentials.sort((a, b) => order(a) - order(b)),
    ...(page === "" ? { note: "No site is open: open the sign-in or payment page first." } : {}),
  };
}

/** A mismatch never names the stored domain: only the public page domain may cross the boundary. */
function domainMismatch(site: string, credential: Credential): string | null {
  if (credential.type === "card") return null;
  const allowed = extractBaseDomain(credential.domain);
  if (allowed === "") return "credential has no authorized domain; remove it and add it again";
  return site === allowed ? null : `domain mismatch: credential is not authorized for ${site}`;
}

async function fill(ctx: ToolContext, session: BrowserSession, { credentialId, purpose, purchase }: Fill): Promise<unknown> {
  const id = (credentialId ?? "").trim();
  if (id === "") throw new Error("vault 'fill' requires credentialId");
  const missing = { error: `credential not found: ${id}` };
  const { state } = await vaultAccess(ctx.dataDir);
  if (state === "unconfigured") return { error: NO_PIN };
  const stored = (await loadVault(ctx.dataDir)).find((c) => c.id === id);
  if (stored === undefined) return missing;
  if (stored.type === "card" && purchase === undefined) return { error: "a card needs `purchase`: the person approves that amount" };
  let chosen = id;

  const key = browserRunKey(ctx.agentId);
  const siteNow = (): string => extractBaseDomain(session.openUrl(key));
  const site = siteNow();
  if (site === "") return { error: "no site is open: open the sign-in or payment page with browser, then call fill" };
  const check = async (): Promise<{ credential: Credential } | { error: string }> => {
    const credential = await getCredential(ctx.dataDir, chosen);
    if (credential === null || credential.type !== stored.type) return missing;
    const mismatch = domainMismatch(site, credential);
    return mismatch === null ? { credential } : { error: mismatch };
  };
  // A locked vault still asks, with the PIN in that same approval, unless this one needs nobody.
  const open = state !== "locked" || await opensAlone(ctx.dataDir, stored);
  if (open) {
    const early = await check();
    if ("error" in early) return early;
  }
  const page = await session.getPage(key);
  // Asked once for the same fields: the page is read again after the approval.
  const verdicts = new Map<string, ReturnType<FieldClassifier>>();
  const { classifyFields } = ctx;
  const classify: FieldClassifier | undefined = classifyFields && ((facts, kind) => {
    const asked = JSON.stringify(facts);
    const verdict = verdicts.get(asked) ?? classifyFields(facts, kind);
    verdicts.set(asked, verdict);
    return verdict;
  });
  const ranCode = (...sites: string[]): { error: string } | null =>
    session.ranCode(page, [site, ...sites])
      ? { error: "not filled: eval ran in this tab or in another open tab of the site. Close that tab or open this page again with browser, then call fill before using eval there" }
      : null;
  const locate = async () => {
    // Also what tells a later document from this one: see `attachPage`.
    const loaded = await page.waitForLoadState("domcontentloaded", { timeout: LOAD_TIMEOUT_MS }).then(() => true, () => false);
    // Frames load after their page does; a page that never finishes is read as it is.
    if (loaded) await page.waitForLoadState("load", { timeout: FRAMES_TIMEOUT_MS }).catch(() => undefined);
    if (!loaded) return { error: "the page is still loading; try again" };
    return ranCode() ?? locateFields(page, stored.type, site, classify);
  };
  const found = await locate();
  if ("error" in found) return found;

  const receiver = found.receiver === undefined ? {} : { receiver: found.receiver };
  const args = {
    action: "fill",
    type: stored.type,
    credentialId: id,
    // An approval answered after a restart only serves for these same arguments.
    ...(stored.type === "card" ? { requiresDeviceSignature: true, site, ...receiver, amount: purchase?.amount, currency: purchase?.currency } : {}),
  };
  const early = open ? await check() : undefined;
  const paymentOf = ({ receiver: to = site, targets }: Exclude<Awaited<ReturnType<typeof locate>>, { error: string }>): Payment | undefined => purchase && {
    purchase,
    shop: shopOf(purchase.site, site, session.visited(key)),
    path: [...new Set([...session.visited(key), site, to])],
    parts: [...new Set(targets.map((target) => target.field.fieldType))],
  };
  const payment = paymentOf(found);
  const credential = early !== undefined && "credential" in early ? early.credential : undefined;
  const automatic = credential?.auto !== undefined && (credential.type === "login" || (payment !== undefined && await paysAlone(credential, payment, page) !== null));
  const same = stored.type === "card" && purchase ? `${purchase.currency} ${purchase.amount} ${payment?.shop}` : undefined;
  const started = startedIn.get(session) ?? new Map<string, Started>();
  startedIn.set(session, started);
  const before = started.get(key);
  // The next step of the same payment is not another one.
  const step = before !== undefined && before.key === same && before.card === id && Date.now() - before.at < SAME_PAYMENT_MS
    && payment?.parts.every((part) => before.left.includes(part)) ? before : undefined;
  let remember = false;
  let told = (_used: string | null): void => undefined;
  const happened = new Promise<string | null>((resolve) => { told = resolve; });
  const use = await describeUse({
    dataDir: ctx.dataDir, page, credential: stored, site, ...receiver,
    visited: session.visited(key), open: state !== "locked",
    ...(stored.type === "card" ? { purchase } : { purpose }),
  });
  const choose = (picked: string, always = false): boolean => {
    if (!use.accounts.some((account) => account.id === picked)) return false;
    chosen = picked;
    remember = always && stored.type === "login";
    return true;
  };
  const newPayment = (): string => randomUUID().slice(0, 8);
  const request = {
    use, choose, automatic, used: happened,
    ...(same !== undefined ? { payment: step?.payment ?? newPayment() } : {}),
  };
  return gated("vault", ctx, args, async () => {
    const locked = automatic ? null : await vaultLockedMessage(ctx.dataDir);
    if (locked !== null) return { error: locked };
    if (siteNow() !== site) return { error: `the page left ${site} while the person was approving; open it again and call fill` };
    const checked = await check();
    if ("error" in checked) return checked;
    const now = await locate();
    if ("error" in now) return now;
    if (now.receiver !== found.receiver) {
      return { error: `the card would now go to ${now.receiver ?? site}, not to ${found.receiver ?? site} as approved; call fill again` };
    }
    // Reading the page takes time, and it may have moved meanwhile.
    if (siteNow() !== site) return { error: `the page left ${site}; open it again and call fill` };
    const { credential } = checked;
    const paid = credential.type === "card" ? paymentOf(now) : undefined;
    const asksNow = { error: "this payment is no longer what the person allowed; call fill again and they will be asked" };
    // The page had time to change since it was read.
    const shown = paid !== undefined && automatic ? await paysAlone(credential, paid, page) : undefined;
    if (shown === null) return asksNow;
    const counted = paid !== undefined && shown !== undefined ? await reservePayment(ctx.dataDir, chosen, paid, shown) : undefined;
    if (counted === null) return asksNow;
    const planned = now.targets.map((target) => ({ ...target, value: valueForField(credential, target.field) ?? "" }));
    const fields = now.targets.map(({ frame, field, handle }) => ({ frame, selector: field.selector, handle }));
    const values = planned.flatMap(({ value, field }) => (value === "" ? [] : [{ value, fieldType: field.fieldType }]));
    // Checked again right here, with nothing to wait for before the protection closes eval.
    const scripted = siteNow() === site ? ranCode(now.receiver ?? site) : asksNow;
    if (scripted !== null) {
      if (counted !== undefined) await settlePayment(ctx.dataDir, chosen, counted, null);
      return scripted;
    }
    session.registerProtection(fields, values, page, site);
    if (now.receiver !== undefined) session.registerProtection([], values, page, now.receiver);
    const parts = new Map<string, boolean>(
      (stored.type === "card" ? ["card-number", "card-expiry", "card-cvv"] : ["identifier", "password"]).map((part) => [part, false]),
    );
    const refused = new Set<string>();
    // What the page saw, kept or not.
    const typed = new Set<string>();
    for (const { handle, field, value } of planned) {
      if (value !== "") typed.add(field.fieldType);
      const done = value !== "" && (await typeIntoField(handle, field, value));
      if (done) parts.set(field.fieldType, true);
      else refused.add(field.fieldType);
    }
    const result = outcome(parts, refused);
    const used = typed.size > 0;
    // Another card, or one the limits count as new, is another payment and is told.
    const continues = counted !== undefined ? counted.before !== undefined : step !== undefined && step.card === chosen;
    if (step !== undefined && !continues) request.payment = newPayment();
    const reference = request.payment;
    told(used && !continues ? chosen : null);
    if (used && same !== undefined && reference !== undefined) {
      const left = [...parts.keys()].filter((part) => !typed.has(part) && (!continues || (step?.left.includes(part) ?? true)));
      if (left.length > 0) started.set(key, { payment: reference, key: same, left, card: chosen, at: Date.now() });
      else started.delete(key);
    }
    if (counted !== undefined) {
      await settlePayment(ctx.dataDir, chosen, counted, used ? [...parts.keys()].filter((part) => !typed.has(part)) : null);
    } else if (remember && used) {
      await changeAuto(ctx.dataDir, chosen, () => ({}));
    }
    return { ...result, ...(used && same !== undefined ? { payment: reference, next: NEXT } : {}), ...(chosen === id ? {} : { used: credential.title }) };
  }, { shown: { title: stored.title, site, ...receiver }, vault: request });
}

function outcome(parts: ReadonlyMap<string, boolean>, refused: ReadonlySet<string>): Record<string, unknown> {
  const filled = [...parts.keys()].filter((part) => parts.get(part) === true && !refused.has(part));
  const missing = [...parts.keys()].filter((part) => !filled.includes(part));
  if (filled.length === 0) return { error: "the page did not accept the values; use browser handoff", missing };
  if (missing.length === 0) {
    return { status: "filled", filled, missing, note: "Nothing was submitted. Press the page's button and check that it worked." };
  }
  return {
    status: "partial",
    filled,
    missing,
    note: refused.size > 0
      ? `The page did not accept ${[...refused].join(", ")}. Use browser handoff for what is missing.`
      : "This page does not show the missing fields. If it asks for them in a next step, press its button and call fill again there.",
  };
}
