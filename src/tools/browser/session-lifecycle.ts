import type { Page } from "patchright";
import { stopProcessTree } from "./launch.js";
import { persist } from "./session-persist.js";
import {
  attachPage,
  launchBrowser,
  restoreTabs,
  setupPage,
  startSweeper,
  sweep,
} from "./session-pages.js";
import { clearProtectionForPage } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";
import { DEFAULT_TIMEOUT_MS, MAIN_RUN, MAX_PAGES, OPEN_TIMEOUT_MS, WEB_URL_RE } from "./types.js";

export function ensurePage(ctx: SessionContext, key = MAIN_RUN): Promise<Page> {
  const tabKey = ctx.active.get(key) ?? key;
  const pending = ctx.opening.get(tabKey);
  if (pending !== undefined) return pending;
  const opened = openOrCreatePage(ctx, key).finally(() => ctx.opening.delete(tabKey));
  ctx.opening.set(tabKey, opened);
  return opened;
}

async function connectBrowser(ctx: SessionContext): Promise<void> {
  if (ctx.deps.connect !== undefined) {
    ctx.browser = await ctx.deps.connect();
  } else if (ctx.opts.cdpEndpoint !== undefined) {
    const { chromium } = await import("patchright");
    // The browser process is managed externally (e.g. an entrypoint script).
    ctx.browser = await chromium.connectOverCDP(ctx.opts.cdpEndpoint);
  } else {
    await launchBrowser(ctx);
  }
}

async function openOrCreatePage(ctx: SessionContext, key: string): Promise<Page> {
  const runKey = key;
  const tabKey = ctx.active.get(runKey) ?? runKey;
  const current = ctx.pages.get(tabKey);
  if (current !== undefined && !current.page.isClosed()) {
    current.usedAt = Date.now();
    current.seq = ++ctx.seq;
    persist(ctx);
    return current.page;
  }
  if (current !== undefined) clearProtectionForPage(ctx, current.page);
  if (ctx.browser === undefined || !ctx.browser.isConnected()) {
    ctx.connecting ??= connectBrowser(ctx).finally(() => {
      ctx.connecting = undefined;
    });
    await ctx.connecting;
  }
  const browser = ctx.browser;
  if (browser === undefined) throw new Error("browser did not start");
  // The default context, so cookies and storage persist across runs; in launch mode, a fresh one.
  const contexts = browser.contexts();
  const context = contexts.length > 0 ? contexts[0] : await browser.newContext();
  await restoreTabs(ctx, context);
  const restoredKey = ctx.active.get(runKey) ?? runKey;
  const restored = ctx.pages.get(restoredKey);
  if (restored !== undefined && !restored.page.isClosed()) {
    restored.usedAt = Date.now();
    restored.seq = ++ctx.seq;
    persist(ctx);
    return restored.page;
  }
  const asleep = ctx.dormant.get(restoredKey);
  if (asleep !== undefined) {
    ctx.dormant.delete(restoredKey);
    if (WEB_URL_RE.test(asleep.url)) {
      const page = await context.newPage();
      page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
      await setupPage(ctx, page, context);
      attachPage(ctx, page);
      await page
        .goto(asleep.url, { waitUntil: "domcontentloaded", timeout: OPEN_TIMEOUT_MS })
        .catch(() => undefined);
      ctx.pages.set(restoredKey, { page, usedAt: Date.now(), seq: ++ctx.seq });
      startSweeper(ctx);
      persist(ctx);
      return page;
    }
  }
  // Idle first: a tab nobody used for hours is not worth keeping, whatever the count.
  await sweep(ctx);
  // Bounded: a new run closes the least recently used tab instead of piling them up.
  while (ctx.pages.size >= MAX_PAGES) {
    let victim: string | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [candidate, entry] of ctx.pages) {
      if (entry.seq < oldest) {
        oldest = entry.seq;
        victim = candidate;
      }
    }
    if (victim === undefined) break;
    const stale = ctx.pages.get(victim)?.page;
    ctx.pages.delete(victim);
    if (stale !== undefined) clearProtectionForPage(ctx, stale);
    await stale?.close().catch(() => undefined);
  }
  const page = await context.newPage();
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  await setupPage(ctx, page, context);
  attachPage(ctx, page);
  ctx.pages.set(tabKey, { page, usedAt: Date.now(), seq: ++ctx.seq });
  startSweeper(ctx);
  persist(ctx);
  return page;
}

/** A new tab in place of one where code of the agent ran: nothing from before can reach it. */
export async function replacePage(ctx: SessionContext, old: Page): Promise<Page> {
  const context = old.context();
  const page = await context.newPage();
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  await setupPage(ctx, page, context);
  attachPage(ctx, page);
  for (const entry of ctx.pages.values()) if (entry.page === old) entry.page = page;
  // The new tab goes on from where the old one was, so what it must cover goes with it.
  for (const { tabs } of ctx.filledSites.values()) tabs.set(page, tabs.get(old) === true);
  clearProtectionForPage(ctx, old);
  await old.close().catch(() => undefined);
  return page;
}

/** The live page, for the vault tool (detection + injection). */
export async function getPage(ctx: SessionContext, key = MAIN_RUN): Promise<Page> {
  return ensurePage(ctx, key);
}

/** The current URL, for domain checks without reading page text. */
export async function currentUrl(ctx: SessionContext, key = MAIN_RUN): Promise<string> {
  return (await ensurePage(ctx, key)).url();
}

/** The open page's URL without starting a browser: empty when this run has none. */
export function openUrl(ctx: SessionContext, key = MAIN_RUN): string {
  const page = ctx.pages.get(ctx.active.get(key) ?? key)?.page;
  return page === undefined || page.isClosed() ? "" : page.url();
}

export async function close(ctx: SessionContext): Promise<void> {
  // Keep the snapshot on disk: the next start reopens these tabs. A session that
  // never touched the browser leaves the previous snapshot untouched.
  if (ctx.browser !== undefined || ctx.pages.size > 0) persist(ctx);
  ctx.persistMuted = true;
  try {
    // In CDP mode only our tabs close (the browser is managed externally); in launch
    // mode the whole browser closes.
    if (ctx.opts.cdpEndpoint !== undefined) {
      for (const entry of ctx.pages.values()) await entry.page.close().catch(() => undefined);
    } else {
      await ctx.browser?.close();
    }
  } catch {
    // best-effort
  }
  if (ctx.sweeper !== undefined) clearInterval(ctx.sweeper);
  ctx.sweeper = undefined;
  ctx.browser = undefined;
  stopProcessTree(ctx.child);
  ctx.child = undefined;
  ctx.browserKind = undefined;
  ctx.browserVersion = undefined;
  ctx.pages.clear();
  ctx.dormant.clear();
  ctx.active.clear();
  ctx.refs.clear();
  ctx.protectedPages.clear();
  ctx.scriptedPages.clear();
  ctx.protectedSecrets.clear();
  ctx.filledSites.clear();
  ctx.restorePromise = undefined;
  ctx.persistMuted = false;
}
