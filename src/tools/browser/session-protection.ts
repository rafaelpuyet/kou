import type { Page } from "patchright";
import { installProtectionInPage, OVERLAY_CSS, PROTECTION_STATE_KEY } from "../../vault/protection.js";
import type { DetectedField } from "../../vault/detector.js";
import { extractBaseDomain } from "../../vault/store.js";
import { containsSecret, redactSecrets, secretVariants } from "./redaction.js";
import type { SessionContext } from "./session-state.js";

export interface FilledValue {
  value: string;
  fieldType: DetectedField["fieldType"];
}

/** Passwords, card numbers and long, mostly numeric identifiers are secret on any page. A CVV, an
 * expiry or an email is only secret where it was filled: elsewhere it is ordinary text. */
function secretEverywhere({ value, fieldType }: FilledValue): boolean {
  if (fieldType === "password" || fieldType === "card-number") return true;
  const digits = value.replace(/\D/g, "").length;
  return digits >= 8 && digits * 2 >= value.replace(/[^\p{L}\p{N}]/gu, "").length;
}

/** Called by the vault after injection: from here on these values never cross the tool. */
export function registerProtection(
  ctx: SessionContext,
  fields: DetectedField[],
  values: FilledValue[],
  page: Page,
  site: string,
): void {
  ctx.protectedFields = fields;
  ctx.protectedPage = page;
  const filled = ctx.filledSites.get(site) ?? { secrets: new Set<string>(), tabs: new WeakMap<Page, boolean>() };
  ctx.filledSites.set(site, filled);
  filled.tabs.set(page, true);
  for (const item of values) {
    for (const variant of secretVariants(item.value)) {
      filled.secrets.add(variant);
      if (secretEverywhere(item)) ctx.protectedSecrets.add(variant);
    }
  }
}

function isOnSite(page: Page, site: string): boolean {
  return page.frames().some((frame) => extractBaseDomain(frame.url()) === site);
}

/** A tab that visits a filled site stays covered through the redirects and links that follow. */
export function trackFilledTab(ctx: SessionContext, page: Page): void {
  for (const [site, filled] of ctx.filledSites) if (isOnSite(page, site)) filled.tabs.set(page, true);
}

/** The agent itself opened another site in this tab: what it shows no longer comes from the fill. */
export function releasePage(ctx: SessionContext, page: Page, from: string): void {
  if (extractBaseDomain(from) === extractBaseDomain(page.url())) return;
  for (const [site, filled] of ctx.filledSites) {
    if (filled.tabs.has(page) && !isOnSite(page, site)) filled.tabs.set(page, false);
  }
}

/** Going back can return to a page that shows the filled values. */
export function holdPage(ctx: SessionContext, page: Page): void {
  for (const filled of ctx.filledSites.values()) if (filled.tabs.has(page)) filled.tabs.set(page, true);
}

function secretsFor(ctx: SessionContext, page: Page | undefined): ReadonlySet<string> {
  const secrets = new Set(ctx.protectedSecrets);
  for (const [site, filled] of ctx.filledSites) {
    if (page !== undefined && filled.tabs.get(page) !== true && !isOnSite(page, site)) continue;
    for (const secret of filled.secrets) secrets.add(secret);
  }
  return secrets;
}

/** True while a credential is protected on a live page: code and vision are closed, not filtered. */
export function hasProtection(ctx: SessionContext): boolean {
  return (
    ctx.protectedFields.length > 0 &&
    (ctx.protectedPage === undefined || !ctx.protectedPage.isClosed())
  );
}

export function fieldsFor(ctx: SessionContext, page: Page): DetectedField[] {
  if (ctx.protectedPage !== undefined && ctx.protectedPage !== page) return [];
  return ctx.protectedFields;
}

export function clearProtectionForPage(ctx: SessionContext, page: Page): void {
  if (ctx.protectedPage !== undefined && ctx.protectedPage !== page) return;
  ctx.protectedFields = [];
  ctx.protectedPage = undefined;
}

export function leaks(ctx: SessionContext, page: Page, value: string): boolean {
  return containsSecret(value, secretsFor(ctx, page));
}

/** Any page-controlled string that crosses the tool boundary, including the title and URL. */
export function clean(ctx: SessionContext, page: Page | undefined, value: string): string {
  return redactSecrets(value, secretsFor(ctx, page));
}

export async function meta(ctx: SessionContext, page: Page): Promise<{ url: string; title: string }> {
  return { url: clean(ctx, page, page.url()), title: clean(ctx, page, await page.title()) };
}

/** The page can lose traps or overlays; reapply before the agent looks at it again. */
export async function reinforce(ctx: SessionContext, page: Page): Promise<void> {
  const fields = fieldsFor(ctx, page);
  if (fields.length === 0) return;
  await page.addStyleTag({ content: OVERLAY_CSS }).catch(() => undefined);
  await page
    .evaluate(installProtectionInPage, { fields, key: PROTECTION_STATE_KEY }, { isolatedContext: false })
    .catch(() => undefined);
}
