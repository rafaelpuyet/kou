import { ensurePage, replacePage } from "./session-lifecycle.js";
import { closeBrowserIfIdle } from "./session-pages.js";
import { persist } from "./session-persist.js";
import { clean, clearProtectionForPage, meta as pageMeta, releasePage } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";
import { FIRST_OPEN_TIMEOUT_MS, MAIN_RUN, OPEN_TIMEOUT_MS, WEB_URL_RE } from "./types.js";

/** Opens a tab, makes it active, and optionally navigates it. */
export async function createTab(
  ctx: SessionContext,
  runKey = MAIN_RUN,
  url?: string,
): Promise<{ id: string; url: string; title: string }> {
  const id = `${runKey}::${++ctx.tabSeq}`;
  const page = await ensurePage(ctx, id);
  ctx.active.set(runKey, id);
  ctx.refs.delete(runKey);
  persist(ctx);
  if (url !== undefined) await navigate(ctx, url, id);
  const meta = await pageMeta(ctx, page);
  return { id, ...meta };
}

/** Every tab this run owns, with the active one marked. */
export async function listTabs(
  ctx: SessionContext,
  runKey = MAIN_RUN,
): Promise<Array<{ id: string; url: string; title: string; active: boolean }>> {
  const active = ctx.active.get(runKey) ?? runKey;
  const ids = [...ctx.pages.keys()].filter(
    (id) => id === runKey || id.startsWith(`${runKey}::`),
  );
  return Promise.all(
    ids.map(async (id) => ({
      id,
      url: clean(ctx, ctx.pages.get(id)?.page, ctx.pages.get(id)?.page.url() ?? ""),
      title: clean(
        ctx,
        ctx.pages.get(id)?.page,
        (await ctx.pages
          .get(id)
          ?.page.title()
          .catch(() => "")) ?? "",
      ),
      active: id === active,
    })),
  );
}

export async function switchTab(
  ctx: SessionContext,
  runKey: string,
  id: string,
): Promise<{ id: string; url: string; title: string }> {
  const page = ctx.pages.get(id)?.page;
  if (page === undefined || (id !== runKey && !id.startsWith(`${runKey}::`))) {
    throw new Error(`unknown tab: ${id}`);
  }
  ctx.active.set(runKey, id);
  ctx.refs.delete(runKey);
  persist(ctx);
  return { id, ...(await pageMeta(ctx, page)) };
}

export async function closeTab(
  ctx: SessionContext,
  runKey: string,
  id: string,
): Promise<{ closed: boolean; active: string }> {
  const entry = ctx.pages.get(id);
  if (entry === undefined || (id !== runKey && !id.startsWith(`${runKey}::`))) {
    return { closed: false, active: ctx.active.get(runKey) ?? runKey };
  }
  ctx.pages.delete(id);
  clearProtectionForPage(ctx, entry.page);
  await entry.page.close().catch(() => undefined);
  if ((ctx.active.get(runKey) ?? runKey) === id) {
    ctx.refs.delete(runKey);
    const next = [...ctx.pages.keys()].find(
      (key) => key === runKey || key.startsWith(`${runKey}::`),
    );
    ctx.active.set(runKey, next ?? runKey);
  }
  persist(ctx);
  await closeBrowserIfIdle(ctx);
  return { closed: true, active: ctx.active.get(runKey) ?? runKey };
}

export async function navigate(
  ctx: SessionContext,
  url: string,
  key = MAIN_RUN,
): Promise<{ url: string; title: string; status: number | null }> {
  const scheme = url.trim().toLowerCase();
  if (
    scheme.startsWith("file:") ||
    scheme.startsWith("javascript:") ||
    scheme.startsWith("data:") ||
    scheme.startsWith("chrome:") ||
    scheme.startsWith("about:")
  ) {
    throw new Error(`blocked URL scheme: ${url.split(":")[0]}`);
  }
  // Only web schemes are navigable: `file:` reads local disk, `data:`/`javascript:`
  // execute in a document that could reach the CDP browser.
  if (!WEB_URL_RE.test(scheme)) throw new Error(`blocked URL scheme: ${url.split(":")[0]}`);
  const current = await ensurePage(ctx, key);
  ctx.refs.delete(key);
  const timeout = ctx.hasOpened ? OPEN_TIMEOUT_MS : FIRST_OPEN_TIMEOUT_MS;
  const from = current.url();
  const page = ctx.scriptedPages.has(current) ? await replacePage(ctx, current) : current;
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  ctx.hasOpened = true;
  releasePage(ctx, page, from);
  // No response means the same document with another hash: the filled fields are still there.
  persist(ctx);
  return { ...(await pageMeta(ctx, page)), status: res?.status() ?? null };
}

/** Opens a URL in this run's tab, or in a new one. */
export async function open(
  ctx: SessionContext,
  url: string,
  newTab: boolean,
  key = MAIN_RUN,
): Promise<{ url: string; title: string; status: number | null; tab?: string }> {
  if (newTab) {
    const tab = await createTab(ctx, key, url);
    return { url: tab.url, title: tab.title, status: null, tab: tab.id };
  }
  return navigate(ctx, url, key);
}
