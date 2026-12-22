import { processEnv } from "../../env.js";
import { truncate } from "../context/context.js";
import { searchInPage } from "./browser-search.js";
import type { SearchOptions, SearchOutcome } from "./browser-search.js";
import { ensurePage } from "./session-lifecycle.js";
import { leaks, meta, reinforce, releasePage } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";
import { MAIN_RUN, MAX_EXTRACT_CHARS } from "./types.js";

/** Visible text: `textContent` reads scripts, styles and hidden nodes as content. */
export async function read(
  ctx: SessionContext,
  maxChars = MAX_EXTRACT_CHARS,
  key = MAIN_RUN,
): Promise<{ url: string; title: string; text: string; blocked?: "empty" | "protected"; error?: string }> {
  const page = await ensurePage(ctx, key);
  await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
  const main = await page.$("main, article, [role=main]").catch(() => null);
  const text = (
    (main === null
      ? await page.innerText("body").catch(() => "")
      : await main.innerText().catch(() => "")) ?? ""
  ).trim();
  const leaked = leaks(ctx, page, text);
  await reinforce(ctx, page);
  if (leaked) {
    return {
      ...(await meta(ctx, page)),
      text: "",
      blocked: "protected",
      error: "the page text contains a protected credential; the value was not returned",
    };
  }
  return {
    ...(await meta(ctx, page)),
    text: truncate(text, maxChars),
    ...(text === "" ? { blocked: "empty" as const } : {}),
  };
}

/** The engines are pages: the session navigates them and parses what they render. */
export async function search(
  ctx: SessionContext,
  query: string,
  options: SearchOptions = {},
  key = MAIN_RUN,
): Promise<SearchOutcome> {
  const page = await ensurePage(ctx, key);
  const from = page.url();
  const outcome = await searchInPage(page, query, {
    ...options,
    mode: ctx.opts.cdpEndpoint !== undefined ? "cdp" : "headless",
    order: options.order ?? processEnv()["KOU_SEARCH_ORDER"]?.trim() ?? "",
  });
  releasePage(ctx, page, from);
  return outcome;
}

export async function screenshot(
  ctx: SessionContext,
  fullPage = false,
  key = MAIN_RUN,
): Promise<{ buffer: Buffer; bytes: number }> {
  const page = await ensurePage(ctx, key);
  await reinforce(ctx, page);
  const buf = await page.screenshot({ fullPage });
  return { buffer: buf, bytes: buf.byteLength };
}

/** Page JS escape hatch. The result never crosses if it carries a protected value. */
export async function evaluate(
  ctx: SessionContext,
  js: string,
  key = MAIN_RUN,
): Promise<{ url: string; title: string; result: string; blocked?: "protected"; error?: string }> {
  const page = await ensurePage(ctx, key);
  // biome-ignore lint/security/noGlobalEval: the page JS escape hatch is intentional.
  const value = await page.evaluate((source) => globalThis.eval(source), js, { isolatedContext: false });
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
  const leaked = leaks(ctx, page, text);
  await reinforce(ctx, page);
  if (leaked) {
    return {
      ...(await meta(ctx, page)),
      result: "",
      blocked: "protected",
      error: "the code returned a protected credential; the value was not returned",
    };
  }
  return { ...(await meta(ctx, page)), result: truncate(text, 8_000) };
}
