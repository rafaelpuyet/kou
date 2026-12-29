import type { Page } from "patchright";
import { redact } from "../logger.js";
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

const PICTURE_TIMEOUT_MS = 4_000;
const PICTURE_BYTES = 60_000;
const PICTURES = 6;
const PICTURE_TYPE = /^image\/(?:png|jpeg|webp|gif|avif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/;

async function picture(page: Page, address: string, site: string): Promise<string | undefined> {
  if (/^data:image\//i.test(address)) return address.length <= PICTURE_BYTES * 1.4 ? address : undefined;
  const host = extractBaseDomain(address);
  // Never an address of this machine or its network, unless the open page is already there.
  if (host !== site && (!address.startsWith("https://") || !/[a-z]\.[a-z]/i.test(host))) return undefined;
  try {
    const response = await page.context().request.get(address, { timeout: PICTURE_TIMEOUT_MS, maxRedirects: 2 });
    const type = (response.headers()["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const body = response.ok() && PICTURE_TYPE.test(type) ? await response.body() : undefined;
    await response.dispose();
    return body !== undefined && body.length > 0 && body.length <= PICTURE_BYTES ? `data:${type};base64,${body.toString("base64")}` : undefined;
  } catch {
    return undefined;
  }
}

async function siteLogo(page: Page, site: string): Promise<string | undefined> {
  const icons = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]'))
      .sort((a, b) => Number(b.rel.startsWith("apple")) - Number(a.rel.startsWith("apple")))
      .map((link) => link.href)).catch(() => []);
  for (const icon of (Array.isArray(icons) ? icons : []).slice(0, 2)) {
    const found = await picture(page, icon, site);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function accountsFor(dataDir: string, chosen: StoredCredential, site: string, open: boolean): Promise<VaultUse["accounts"]> {
  const here = open && chosen.type === "login" ? await loginsForSite(dataDir, site) : undefined;
  const others = (await loadVault(dataDir)).filter((item) =>
    item.id !== chosen.id && item.type === chosen.type && (item.type === "card" || here?.has(item.id) === true));
  return Promise.all([chosen, ...others].map(async ({ id, title, type }) => {
    const card = open && type === "card" ? await getCredential(dataDir, id) : null;
    return { id, title, ...(card?.type === "card" ? { last4: card.number.replace(/\D/g, "").slice(-4) } : {}) };
  }));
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
  const origin = extractBaseDomain(claimed);
  const shopSite = origin !== "" && origin !== site && visited.includes(origin) ? origin : undefined;
  const [accounts, logo, images] = await Promise.all([
    accountsFor(dataDir, credential, site, open),
    // The icon of a payment service says nothing about the shop.
    shopSite === undefined ? siteLogo(page, site) : undefined,
    Promise.all(items.map((item, index) => item.image !== undefined && index < PICTURES ? picture(page, item.image, site) : undefined)),
  ]);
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
