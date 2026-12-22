// Search inside the browser: the engines are pages, not an API. Each adapter knows
// where its results live, how its links are wrapped, and what a block looks like.
import type { Page } from "patchright";

export type EngineId = "duckduckgo" | "google" | "bing";
export type SearchBlock = "captcha" | "consent" | "empty" | "timeout";

export interface SearchResult {
  title: string;
  /** Null when the engine wraps the destination in an opaque token (Google /goto). */
  url: string | null;
  host: string;
  snippet: string;
  /** The href to navigate when `url` is null; it resolves to the real page. */
  redirect?: string;
}

export interface SearchAttempt {
  engine: EngineId;
  ms: number;
  count: number;
  blocked?: SearchBlock;
}

export interface SearchOutcome {
  engine: EngineId | null;
  query: string;
  results: SearchResult[];
  attempts: SearchAttempt[];
  tab: string;
}

export interface SearchOptions {
  count?: number;
  engine?: EngineId;
  order?: string;
  market?: string;
  mode?: "headless" | "cdp";
  timeoutMs?: number;
}

interface EngineConfig {
  item: string;
  anchor: string;
  title: string;
  snippet: string;
  cite: string;
  ad: string;
}

const ENGINES: Record<EngineId, EngineConfig> = {
  google: {
    item: "#search a:has(h3)",
    anchor: "",
    title: "h3",
    snippet: "",
    cite: "cite",
    ad: "#tads, [data-text-ad]",
  },
  duckduckgo: {
    item: "article[data-testid=result]",
    anchor: 'a[data-testid="result-title-a"]',
    title: "",
    snippet: '[data-result="snippet"]',
    cite: "",
    ad: '[data-testid="ad"]',
  },
  bing: {
    item: "li.b_algo",
    anchor: "h2 a",
    title: "h2",
    snippet: ".b_caption p",
    cite: "",
    ad: "",
  },
};

const LANGUAGE: Record<string, string> = {
  cl: "es",
  ar: "es",
  mx: "es",
  pe: "es",
  co: "es",
  es: "es",
  br: "pt",
  pt: "pt",
  us: "en",
  gb: "en",
  ca: "en",
};

/** `cl-CL` (the shipped default) and `cl-es` both parse to Chile/Spanish. */
export function parseMarket(market: string): { hl: string; gl: string; kl: string; cc: string } {
  const [rawCountry, rawLanguage] = (market.trim().toLowerCase() || "cl-cl").split("-");
  const country = rawCountry || "cl";
  const language =
    rawLanguage !== undefined && rawLanguage !== country && /^[a-z]{2}$/.test(rawLanguage)
      ? rawLanguage
      : (LANGUAGE[country] ?? "en");
  return { hl: language, gl: country, kl: `${country}-${language}`, cc: country.toUpperCase() };
}

export function searchUrl(engine: EngineId, query: string, market = "cl-CL"): string {
  const m = parseMarket(market);
  const q = encodeURIComponent(query);
  if (engine === "google") return `https://www.google.com/search?q=${q}&hl=${m.hl}&gl=${m.gl}&pws=0&num=20`;
  if (engine === "duckduckgo") return `https://duckduckgo.com/?q=${q}&kl=${m.kl}`;
  return `https://www.bing.com/search?q=${q}&cc=${m.cc}&setlang=${m.hl}`;
}

/** DuckDuckGo and Google first; the headless browser cannot use Google at all. */
export function engineOrder(mode: "headless" | "cdp", configured = ""): EngineId[] {
  const chosen = configured
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part): part is EngineId => part === "duckduckgo" || part === "google" || part === "bing");
  if (chosen.length > 0) return [...new Set(chosen)];
  return mode === "cdp" ? ["duckduckgo", "google", "bing"] : ["duckduckgo", "bing", "google"];
}

function hostFromCite(cite: string): string {
  const match = /https?:\/\/([^/\s\u203a]+)/i.exec(cite);
  return match?.[1] ?? "";
}

function direct(href: string, base?: string): { url: string; host: string } | null {
  try {
    const url = new URL(href, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { url: url.href, host: url.hostname };
  } catch {
    return null;
  }
}

function base64Url(value: string): string | null {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    return Buffer.from(padded, "base64").toString("utf-8");
  } catch {
    return null;
  }
}

/** Turns an engine href into the destination, or into the token to navigate. */
export function decodeResultHref(
  engine: EngineId,
  href: string,
  cite = "",
): { url: string | null; host: string; redirect?: string } {
  if (href === "") return { url: null, host: "" };

  if (engine === "google") {
    try {
      const link = new URL(href, "https://www.google.com");
      const target = link.searchParams.get("q") ?? link.searchParams.get("url");
      if (link.pathname === "/url" && target !== null) {
        const resolved = direct(target);
        if (resolved !== null) return resolved;
      }
      if (link.pathname === "/goto") {
        return { url: null, host: hostFromCite(cite), redirect: link.href };
      }
    } catch {
      // fall through to a direct URL
    }
    return direct(href) ?? { url: null, host: hostFromCite(cite) };
  }

  if (engine === "duckduckgo") {
    try {
      const link = new URL(href, "https://duckduckgo.com");
      const target = link.searchParams.get("uddg");
      if (target !== null) {
        const resolved = direct(decodeURIComponent(target));
        if (resolved !== null) return resolved;
      }
    } catch {
      // fall through to a direct URL
    }
    return direct(href) ?? { url: null, host: "" };
  }

  try {
    const link = new URL(href, "https://www.bing.com");
    const token = link.searchParams.get("u");
    if (token?.startsWith("a1") === true) {
      const decoded = base64Url(token.slice(2));
      const resolved = decoded === null ? null : direct(decoded);
      if (resolved !== null) return resolved;
    }
  } catch {
    // fall through to a direct URL
  }
  return direct(href) ?? { url: null, host: "" };
}

/** A blocked engine often answers 200 with a punishment page: the URL and the text say it. */
export function blockedFrom(url: string, text: string, hasCaptcha: boolean): SearchBlock | null {
  if (/\/sorry(?:[/?]|$)/i.test(url) || /home-error|\/418(?:[/?]|$)/i.test(url) || hasCaptcha) {
    return "captcha";
  }
  if (
    /unusual traffic|trafico inusual|bots use duckduckgo|complete the following challenge|verifying you are human|verify you are human/i.test(
      text,
    )
  ) {
    return "captcha";
  }
  if (/before you continue|antes de continuar/i.test(text) && /accept|aceptar/i.test(text)) {
    return "consent";
  }
  return null;
}

interface RawResult {
  title: string;
  href: string;
  snippet: string;
  cite: string;
  ad: boolean;
}

async function waitForResults(
  page: Page,
  config: EngineConfig,
  timeoutMs: number,
): Promise<{ blocked?: SearchBlock; count: number }> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const hasCaptcha = (await page.$("#captcha-form, iframe[src*='recaptcha']").catch(() => null)) !== null;
    const text = await page.innerText("body").catch(() => "");
    const blocked = blockedFrom(page.url(), text, hasCaptcha);
    if (blocked !== null) return { blocked, count: 0 };
    const count = await page.$$eval(config.item, (nodes) => nodes.length).catch(() => 0);
    if (count > 0) return { count };
    await page.waitForTimeout(250);
  }
  return { count: 0 };
}

async function readResults(page: Page, config: EngineConfig): Promise<RawResult[]> {
  return page.$$eval(
    config.item,
    (nodes, cfg) =>
      nodes.map((node) => {
        const anchor = cfg.anchor === "" ? node : node.querySelector(cfg.anchor);
        const titleNode = cfg.title === "" ? anchor : node.querySelector(cfg.title);
        const snippetNode = cfg.snippet === "" ? null : node.querySelector(cfg.snippet);
        const citeNode = cfg.cite === "" ? null : node.querySelector(cfg.cite);
        return {
          title: (titleNode?.textContent ?? "").trim(),
          href: anchor instanceof HTMLAnchorElement ? anchor.href : "",
          snippet: (snippetNode?.textContent ?? "").trim(),
          cite: (citeNode?.textContent ?? "").trim(),
          ad: cfg.ad !== "" && (node.matches(cfg.ad) || node.closest(cfg.ad) !== null),
        };
      }),
    config,
  );
}

/** Navigates the given page through the engines until one answers with results. */
export async function searchInPage(
  page: Page,
  query: string,
  options: SearchOptions = {},
): Promise<SearchOutcome> {
  const market = options.market ?? "cl-CL";
  const count = Math.min(Math.max(options.count ?? 5, 1), 10);
  const timeoutMs = options.timeoutMs ?? 6_000;
  const order = options.engine !== undefined ? [options.engine] : engineOrder(options.mode ?? "headless", options.order);
  const attempts: SearchAttempt[] = [];

  for (const engine of order) {
    const started = Date.now();
    try {
      await page.goto(searchUrl(engine, query, market), { waitUntil: "domcontentloaded", timeout: 60_000 });
    } catch {
      attempts.push({ engine, ms: Date.now() - started, count: 0, blocked: "timeout" });
      continue;
    }
    const waited = await waitForResults(page, ENGINES[engine], timeoutMs);
    if (waited.blocked !== undefined) {
      attempts.push({ engine, ms: Date.now() - started, count: 0, blocked: waited.blocked });
      continue;
    }
    const raw = await readResults(page, ENGINES[engine]).catch(() => []);
    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (item.ad || (item.href === "" && item.title === "")) continue;
      const decoded = decodeResultHref(engine, item.href, item.cite);
      const key = decoded.url ?? decoded.redirect ?? item.title;
      if (key === "" || seen.has(key)) continue;
      seen.add(key);
      results.push({
        title: item.title || decoded.host || item.href,
        url: decoded.url,
        host: decoded.host,
        snippet: item.snippet,
        ...(decoded.redirect !== undefined ? { redirect: decoded.redirect } : {}),
      });
      if (results.length >= count) break;
    }
    if (results.length > 0) {
      attempts.push({ engine, ms: Date.now() - started, count: results.length });
      return { engine, query, results, attempts, tab: page.url() };
    }
    attempts.push({ engine, ms: Date.now() - started, count: 0, blocked: "empty" });
  }

  return { engine: null, query, results: [], attempts, tab: page.url() };
}
