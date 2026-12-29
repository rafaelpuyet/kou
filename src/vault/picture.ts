import { lookup } from "node:dns";
import { readFile } from "node:fs/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { withPathLock, writeFileAtomic } from "../atomic.js";
import { log } from "../logger.js";
import { extractBaseDomain, openRaw, sealRaw } from "./crypto.js";
import { iconsFile } from "./paths.js";
import { unlockedKey } from "./state.js";
import type { EncryptedField } from "./types.js";

const TIMEOUT_MS = 4_000;
const MAX_BYTES = 60_000;
const PAGE_BYTES = 2_000_000;
const REDIRECTS = 2;
const TYPE = /^image\/(?:png|jpeg|webp|gif|avif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/;

// Two lists: one alone would read every IPv4 address as part of ::/3.
const inside4 = new BlockList();
const inside6 = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) inside4.addSubnet(net, bits, "ipv4");
// Only 2000::/3 is public.
for (const [net, bits] of [["::", 3], ["4000::", 2], ["8000::", 1], ["2001:db8::", 32], ["2002::", 16]] as const) inside6.addSubnet(net, bits, "ipv6");

/** The connection uses the very address that was checked. */
const publicLookup: LookupFunction = (host, options, done) => {
  lookup(host, { ...options, all: true }, (err, found) => {
    const all = Array.isArray(found) ? found : [];
    if (err !== null || all.length === 0 || all.some(({ address, family }) => (family === 6 ? inside6.check(address, "ipv6") : inside4.check(address, "ipv4")))) {
      done(err ?? new Error("not a public address"), "", 4);
    } else if (options.all === true) done(null, all);
    else done(null, all[0]?.address ?? "", all[0]?.family);
  });
};

function request(url: URL, own: boolean, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    get(url, { signal, ...(own ? {} : { lookup: publicLookup }), headers: { accept: "image/*,text/html;q=0.9", "user-agent": "Mozilla/5.0" } }, resolve).on("error", reject);
  });
}

/** What a public address answers, asked without the person's cookies; undefined when it is of another type or too big.
 * `site` is the open page's own, which may be on this machine. */
async function read(address: string, site: string, types: RegExp, max: number): Promise<{ type: string; body: Buffer; url: URL } | undefined> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let url = new URL(address);
    for (let hop = 0; hop <= REDIRECTS; hop += 1) {
      const own = extractBaseDomain(url.href) === site;
      // An address written as a number skips the lookup, so it is refused here.
      if (!own && (url.protocol !== "https:" || isIP(url.hostname.replace(/[[\]]/g, "")) !== 0)) return undefined;
      if (own && !/^https?:$/.test(url.protocol)) return undefined;
      const local = own && (site === "localhost" || isIP(site) !== 0);
      const response = await request(url, local, signal);
      const { statusCode = 0, headers } = response;
      if (statusCode >= 300 && statusCode < 400 && headers.location !== undefined) {
        response.destroy();
        url = new URL(headers.location, url);
        continue;
      }
      const type = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      const chunks: Buffer[] = [];
      let size = 0;
      if (statusCode === 200 && types.test(type)) {
        for await (const chunk of response as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > max) break;
          chunks.push(chunk);
        }
      }
      response.destroy();
      return size > 0 && size <= max ? { type, body: Buffer.concat(chunks), url } : undefined;
    }
  } catch {
    // A card without the picture is still whole.
  }
  return undefined;
}

/** A small picture as a data URI. */
export async function pictureOf(address: string, site: string): Promise<string | undefined> {
  if (/^data:image\//i.test(address)) return address.length <= MAX_BYTES * 1.4 ? address : undefined;
  const found = await read(address, site, TYPE, MAX_BYTES);
  return found && `data:${found.type};base64,${found.body.toString("base64")}`;
}

type Icons = Partial<Record<string, string>>;

const ICONS_AAD = "vault:icons";
/** Seen since Kou started, by site. On disk they are sealed like the site itself, so only an open vault reads or writes them. */
const seen = new Map<string, Icons>();

function seenIn(dataDir: string): Icons {
  const icons = seen.get(dataDir) ?? {};
  seen.set(dataDir, icons);
  return icons;
}

async function savedIcons(dataDir: string): Promise<Icons> {
  const key = unlockedKey(dataDir);
  if (key === undefined) return {};
  try {
    return JSON.parse(openRaw(key, JSON.parse(await readFile(iconsFile(dataDir), "utf-8")) as EncryptedField, ICONS_AAD)) as Icons;
  } catch {
    // None yet, or sealed with an earlier PIN: they are found again.
    return {};
  }
}

/** Without `logo` the site is forgotten. */
export async function keepIcon(dataDir: string, site: string, logo?: string): Promise<void> {
  const icons = seenIn(dataDir);
  if (logo === undefined) delete icons[site];
  else icons[site] = logo;
  const key = unlockedKey(dataDir);
  if (key === undefined) return;
  try {
    await withPathLock(iconsFile(dataDir), async () => {
      const { [site]: _old, ...others } = await savedIcons(dataDir);
      await writeFileAtomic(iconsFile(dataDir), JSON.stringify(sealRaw(key, JSON.stringify(logo === undefined ? others : { ...others, [site]: logo }), ICONS_AAD)), 0o600);
    });
  } catch (err) {
    log.warn(`[vault] site icon not saved: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The icon a site declares on its first page, or the one every browser looks for. */
export async function siteIcon(dataDir: string, site: string, homes = [`https://${site}/`, `https://www.${site}/`]): Promise<string | undefined> {
  const saved = (await savedIcons(dataDir))[site];
  let found: string | undefined = seenIn(dataDir)[site] ?? saved;
  for (const home of homes) {
    if (found !== undefined) break;
    found = await iconFrom(home, site);
  }
  if (found !== undefined && found !== saved) await keepIcon(dataDir, site, found);
  return found;
}

async function iconFrom(home: string, site: string): Promise<string | undefined> {
  const page = await read(home, site, /^text\/html$/, PAGE_BYTES);
  const base = page?.url ?? new URL(home);
  const attribute = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(1).find((value) => value !== undefined) ?? "";
  const declared = (page?.body.toString("utf-8").match(/<link\b[^<>]{0,2000}>/gi) ?? [])
    .map((tag) => ({ rel: attribute(tag, "rel").toLowerCase(), href: attribute(tag, "href").replaceAll("&amp;", "&") }))
    .filter(({ rel, href }) => href !== "" && /(?:^|\s)(?:icon|apple-touch-icon)(?:\s|$)/.test(rel))
    .sort((a, b) => Number(b.rel.startsWith("apple")) - Number(a.rel.startsWith("apple")));
  for (const href of [...declared.slice(0, 2).map((link) => link.href), "/favicon.ico"]) {
    const found = URL.canParse(href, base.href) ? await pictureOf(new URL(href, base).href, site) : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
}
