import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { BrowserContext, Page } from "patchright";
import { PROTECTION_STATE_KEY } from "../../vault/protection.js";
import {
  browserLaunchArgs,
  browserUserAgent,
  browserUserAgentMetadata,
  freePort,
  resolveBrowserExecutable,
  stopProcessTree,
  waitForCdp,
} from "./launch.js";
import { loadSavedTabs, persist } from "./session-persist.js";
import { clearProtectionForPage, trackFilledTab } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";
import {
  DEFAULT_TIMEOUT_MS,
  DORMANT_PAGE_MS,
  IDLE_PAGE_MS,
  MAX_PAGES,
  OPEN_TIMEOUT_MS,
  SWEEP_MS,
  WEB_URL_RE,
} from "./types.js";

export async function launchBrowser(ctx: SessionContext): Promise<void> {
  const { chromium } = await import("patchright");
  const resolved = resolveBrowserExecutable(ctx.opts, chromium.executablePath());
  const profileDir = resolve(ctx.opts.profileDir);
  await mkdir(profileDir, { recursive: true });
  const port = await freePort();
  const args = browserLaunchArgs(port, profileDir, ctx.opts.args);
  const endpoint = `http://127.0.0.1:${port}`;
  const child = spawn(resolved.executablePath, args, {
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  ctx.child = child;
  try {
    await waitForCdp(endpoint, child);
    ctx.browser = await chromium.connectOverCDP(endpoint);
    ctx.browserKind = resolved.kind;
    ctx.browserVersion = ctx.browser.version();
  } catch (error) {
    stopProcessTree(child);
    ctx.child = undefined;
    throw error;
  }
}

export async function setupPage(ctx: SessionContext, page: Page, context: BrowserContext): Promise<void> {
  if (typeof context.newCDPSession !== "function") return;
  const cdp = await context.newCDPSession(page);
  await cdp.send("Page.enable");
  // Raw CDP injection keeps esbuild's `__name` helper available to serialized callbacks
  // without Patchright's route-based addInitScript, which is itself detectable.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "globalThis.__name = (fn) => fn;",
  });
  if (ctx.browserKind !== undefined && ctx.browserVersion !== undefined) {
    // Zero width, height and scale keep the real viewport; only the screen is overridden,
    // because headless reports 800x600 even when the window is larger.
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 0,
      height: 0,
      deviceScaleFactor: 0,
      mobile: false,
      screenWidth: 1920,
      screenHeight: 1080,
    });
    await cdp.send("Emulation.setUserAgentOverride", {
      userAgent: browserUserAgent(ctx.browserKind, ctx.browserVersion),
      userAgentMetadata: browserUserAgentMetadata(),
    });
  }
}

export function attachPage(ctx: SessionContext, page: Page): void {
  // Protection belongs to the document it was installed on: once a real navigation drops
  // the page-side state, the old fields must stop covering and closing the new page.
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    trackFilledTab(ctx, page);
    persist(ctx);
    void page
      .evaluate((key) => {
        const g = globalThis as unknown as Record<symbol, { doc?: unknown } | undefined>;
        const state = g[Symbol.for(key)];
        return state !== undefined && state.doc === document;
      }, PROTECTION_STATE_KEY, { isolatedContext: false })
      .then((alive) => {
        if (alive !== true) clearProtectionForPage(ctx, page);
      })
      .catch(() => clearProtectionForPage(ctx, page));
  });
  page.on("close", () => {
    for (const [key, entry] of ctx.pages) {
      if (entry.page === page) {
        ctx.pages.delete(key);
        break;
      }
    }
    clearProtectionForPage(ctx, page);
    persist(ctx);
  });
}

/** Reopen the previous run's tabs once per session, right after connecting. */
export async function restoreTabs(ctx: SessionContext, context: BrowserContext): Promise<void> {
  if (ctx.deps.tabsPath === undefined || ctx.opts.cdpEndpoint !== undefined) return;
  if ([...ctx.pages.values()].some((entry) => !entry.page.isClosed())) return;
  if (ctx.restorePromise === undefined) ctx.restorePromise = doRestoreTabs(ctx, context);
  await ctx.restorePromise;
}

async function doRestoreTabs(ctx: SessionContext, context: BrowserContext): Promise<void> {
  const saved = loadSavedTabs(ctx);
  if (saved === undefined) return;
  const now = Date.now();
  let tabs = saved.tabs.filter(
    (tab) => tab.dormant !== true && now - tab.usedAt <= IDLE_PAGE_MS,
  );
  if (tabs.length > MAX_PAGES) {
    const keep = new Set(
      [...tabs]
        .sort((a, b) => b.seq - a.seq)
        .slice(0, MAX_PAGES)
        .map((tab) => tab.key),
    );
    tabs = tabs.filter((tab) => keep.has(tab.key));
  }
  const freshDormant = saved.tabs.filter(
    (tab) =>
      now - tab.usedAt <= DORMANT_PAGE_MS &&
      (tab.dormant === true || now - tab.usedAt > IDLE_PAGE_MS),
  );
  let dormant = freshDormant;
  if (freshDormant.length > MAX_PAGES) {
    const keep = new Set(
      [...freshDormant]
        .sort((a, b) => b.seq - a.seq)
        .slice(0, MAX_PAGES)
        .map((tab) => tab.key),
    );
    dormant = freshDormant.filter((tab) => keep.has(tab.key));
  }
  ctx.persistMuted = true;
  try {
    ctx.dormant.clear();
    for (const tab of dormant) {
      ctx.dormant.set(tab.key, { url: tab.url, usedAt: tab.usedAt, seq: tab.seq });
    }
    // Chromium may bring pages of its own; the tabs come from the snapshot only.
    const existing = typeof context.pages === "function" ? context.pages() : [];
    for (const page of existing) await page.close().catch(() => undefined);
    for (const tab of tabs) {
      const page = await context.newPage();
      page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
      await setupPage(ctx, page, context);
      attachPage(ctx, page);
      ctx.pages.set(tab.key, { page, usedAt: tab.usedAt, seq: tab.seq });
      ctx.seq = Math.max(ctx.seq, tab.seq);
      const suffix = /::(\d+)$/.exec(tab.key);
      if (suffix !== null) ctx.tabSeq = Math.max(ctx.tabSeq, Number(suffix[1]));
      if (WEB_URL_RE.test(tab.url)) {
        await page
          .goto(tab.url, { waitUntil: "domcontentloaded", timeout: OPEN_TIMEOUT_MS })
          .catch(() => undefined);
      }
    }
    for (const [runKey, tabKey] of Object.entries(saved.active)) {
      if (ctx.pages.has(tabKey) || ctx.dormant.has(tabKey)) ctx.active.set(runKey, tabKey);
    }
    ctx.seq = Math.max(ctx.seq, saved.seq);
    ctx.tabSeq = Math.max(ctx.tabSeq, saved.tabSeq);
    if (tabs.length > 0) startSweeper(ctx);
  } finally {
    ctx.persistMuted = false;
  }
  persist(ctx);
}

function pruneDormant(ctx: SessionContext, now: number): void {
  for (const [key, entry] of ctx.dormant) {
    if (now - entry.usedAt > DORMANT_PAGE_MS) ctx.dormant.delete(key);
  }
  if (ctx.dormant.size <= MAX_PAGES) return;
  const keep = new Set(
    [...ctx.dormant.entries()]
      .sort((a, b) => b[1].seq - a[1].seq)
      .slice(0, MAX_PAGES)
      .map(([key]) => key),
  );
  for (const key of ctx.dormant.keys()) {
    if (!keep.has(key)) ctx.dormant.delete(key);
  }
}

/** Closes the managed browser when it has no live pages left; it relaunches on next use. */
export async function closeBrowserIfIdle(ctx: SessionContext): Promise<void> {
  if (ctx.persistMuted || ctx.opening.size > 0 || ctx.pages.size > 0 || ctx.browser === undefined) return;
  if (ctx.opts.cdpEndpoint !== undefined) return;
  const browser = ctx.browser;
  const child = ctx.child;
  ctx.browser = undefined;
  ctx.child = undefined;
  ctx.browserKind = undefined;
  ctx.browserVersion = undefined;
  ctx.restorePromise = undefined;
  if (ctx.sweeper !== undefined) {
    clearInterval(ctx.sweeper);
    ctx.sweeper = undefined;
  }
  ctx.persistMuted = true;
  try {
    await browser.close().catch(() => undefined);
  } finally {
    ctx.persistMuted = false;
  }
  stopProcessTree(child);
}

/** Closes every tab untouched for `IDLE_PAGE_MS`, keeping its URL dormant; returns how many went. */
export async function sweep(ctx: SessionContext): Promise<number> {
  const now = Date.now();
  let closed = 0;
  for (const [key, entry] of ctx.pages) {
    if (now - entry.usedAt <= IDLE_PAGE_MS) continue;
    let url = "";
    try {
      url = entry.page.url();
    } catch {
      url = "";
    }
    ctx.pages.delete(key);
    clearProtectionForPage(ctx, entry.page);
    if (WEB_URL_RE.test(url)) {
      ctx.dormant.set(key, { url, usedAt: entry.usedAt, seq: entry.seq });
    }
    await entry.page.close().catch(() => undefined);
    closed += 1;
  }
  pruneDormant(ctx, now);
  if (closed > 0) persist(ctx);
  await closeBrowserIfIdle(ctx);
  return closed;
}

export function startSweeper(ctx: SessionContext): void {
  if (ctx.sweeper !== undefined) return;
  // unref: the timer never keeps the process alive on its own.
  ctx.sweeper = setInterval(() => void sweep(ctx), SWEEP_MS);
  ctx.sweeper.unref?.();
}
