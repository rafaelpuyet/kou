import type { Page } from "patchright";
import { redact } from "../logger.js";
import { keepIcon, pictureOf } from "./picture.js";
import { lastDigits } from "./crypto.js";
import { extractBaseDomain, getCredential, loadVault, loginsForSite } from "./store.js";
import type { StoredCredential } from "./types.js";

export interface PurchaseItem {
  name: string;
  detail?: string;
  amount?: number;
  image?: string;
}

export interface Purchase {
  amount: number;
  /** ISO 4217. */
  currency: string;
  shop?: string;
  /** The shop's domain when another site takes the payment. */
  site?: string;
  /** When it charges again. */
  recurring?: string;
  items?: PurchaseItem[];
}

/** What the person sees before a saved account or card is used. Only `site` and `receiver` are facts of the page;
 * `purpose` and the words of `purchase` are the agent's. */
export interface VaultUse {
  type: "login" | "card";
  site: string;
  receiver?: string;
  /** Pictures travel inside, so showing them asks nothing to any server. */
  logo?: string;
  purpose?: string;
  purchase?: Purchase;
  /** The one proposed goes first. */
  accounts: Array<{ id: string; title: string; last4?: string }>;
}

const PICTURES = 6;

async function siteLogo(page: Page, site: string): Promise<string | undefined> {
  const icons = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]'))
      .sort((a, b) => Number(b.rel.startsWith("apple")) - Number(a.rel.startsWith("apple")))
      .map((link) => link.href)).catch(() => []);
  for (const icon of (Array.isArray(icons) ? icons : []).slice(0, 2)) {
    const found = await pictureOf(icon, site);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function accountsFor(dataDir: string, chosen: StoredCredential, site: string, open: boolean): Promise<VaultUse["accounts"]> {
  const here = open && chosen.type === "login" ? await loginsForSite(dataDir, site) : undefined;
  const others = (await loadVault(dataDir)).filter((item) =>
    item.id !== chosen.id && item.type === chosen.type && (item.type === "card" || here?.has(item.id) === true));
  return Promise.all([chosen, ...others].map(async (stored) => {
    const { id, title, type } = stored;
    if (type === "login") return { id, title };
    // With the vault locked only what is used without asking opens.
    const card = stored.last4 === undefined ? await getCredential(dataDir, id).catch(() => null) : null;
    const last4 = card?.type === "card" ? lastDigits(card.number) : stored.last4;
    return { id, title, ...(last4 !== undefined ? { last4 } : {}) };
  }));
}

/** The shop's own site: the one the agent names only if the page came through it. */
export function shopOf(claimed: string | undefined, site: string, visited: readonly string[]): string {
  const origin = extractBaseDomain(claimed ?? "");
  return visited.includes(origin) ? origin : site;
}

export async function describeUse(options: {
  dataDir: string;
  page: Page;
  credential: StoredCredential;
  site: string;
  receiver?: string;
  /** Sites the open page went through on its own. */
  visited: readonly string[];
  open: boolean;
  purpose?: string;
  purchase?: Purchase;
}): Promise<VaultUse> {
  const { dataDir, page, credential, site, receiver, visited, open, purpose, purchase } = options;
  const { site: claimed = "", shop, recurring, items = [], ...total } = purchase ?? {};
  const origin = shopOf(claimed, site, visited);
  const shopSite = origin === site ? undefined : origin;
  const [accounts, logo, images] = await Promise.all([
    accountsFor(dataDir, credential, site, open),
    // The icon of a payment service says nothing about the shop.
    shopSite === undefined ? siteLogo(page, site) : undefined,
    Promise.all(items.map((item, index) => item.image !== undefined && index < PICTURES ? pictureOf(item.image, site) : undefined)),
  ]);
  if (credential.type === "login" && logo !== undefined) await keepIcon(dataDir, site, logo);
  return {
    type: credential.type,
    site,
    accounts,
    ...(receiver !== undefined ? { receiver } : {}),
    ...(logo !== undefined ? { logo } : {}),
    ...(purpose !== undefined ? { purpose: redact(purpose) } : {}),
    ...(purchase !== undefined ? {
      purchase: {
        ...(total as Pick<Purchase, "amount" | "currency">),
        ...(shop !== undefined ? { shop: redact(shop) } : {}),
        ...(shopSite !== undefined ? { site: shopSite } : {}),
        ...(recurring !== undefined ? { recurring: redact(recurring) } : {}),
        items: items.map(({ image: _image, name, detail, ...rest }, index) => ({
          ...rest,
          name: redact(name),
          ...(detail !== undefined ? { detail: redact(detail) } : {}),
          ...(images[index] !== undefined ? { image: images[index] } : {}),
        })),
      },
    } : {}),
  };
}
