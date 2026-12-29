import type { ElementHandle, Frame, Locator, Page } from "patchright";
import type { DetectedField } from "../../vault/detector.js";
import { extractBaseDomain } from "../../vault/store.js";
import { containsSecret, MASKED, redactSecrets, secretVariants } from "./redaction.js";
import type { SessionContext } from "./session-state.js";

export interface FilledValue {
  value: string;
  fieldType: DetectedField["fieldType"];
}

/** A field the vault fills, tied to its element: another one that later matches the selector is not it. */
export interface ProtectedField {
  frame: Frame;
  selector: string;
  handle: ElementHandle;
}

/** Passwords, card numbers and long, mostly numeric identifiers are secret on any page. A CVV, an
 * expiry or an email is only secret where it was filled: elsewhere it is ordinary text. */
function secretEverywhere({ value, fieldType }: FilledValue): boolean {
  if (fieldType === "password" || fieldType === "card-number") return true;
  const digits = value.replace(/\D/g, "").length;
  return digits >= 8 && digits * 2 >= value.replace(/[^\p{L}\p{N}]/gu, "").length;
}

/** A month or a year on its own identifies nothing, and hiding it would hide half of any page. */
function identifiesNothing({ value, fieldType }: FilledValue): boolean {
  return fieldType === "card-expiry" && /^(\d{1,2}|\d{4})$/.test(value.trim()) && !/^(0[1-9]|1[0-2])\d{2}$/.test(value.trim());
}

/** Called by the vault right before it types: from here on these values never cross the tool. */
export function registerProtection(
  ctx: SessionContext,
  fields: ProtectedField[],
  values: FilledValue[],
  page: Page,
  site: string,
): void {
  ctx.protectedPages.set(page, [...(ctx.protectedPages.get(page) ?? []), ...fields]);
  const filled = ctx.filledSites.get(site) ?? { secrets: new Set<string>(), tabs: new WeakMap<Page, boolean>() };
  ctx.filledSites.set(site, filled);
  filled.tabs.set(page, true);
  for (const item of values) {
    if (identifiesNothing(item)) continue;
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

export function hasSecrets(ctx: SessionContext, page: Page): boolean {
  return secretsFor(ctx, page).size > 0;
}

/** True while a filled document is still open: code and vision questions are closed, not filtered. */
export function hasProtection(ctx: SessionContext): boolean {
  return [...ctx.protectedPages.keys()].some((page) => !page.isClosed());
}

/** The filled fields that are still on the page. */
export async function fieldsFor(ctx: SessionContext, page: Page): Promise<ProtectedField[]> {
  const fields = ctx.protectedPages.get(page) ?? [];
  const live = await Promise.all(fields.map((field) => field.handle.evaluate((el) => el.isConnected).catch(() => false)));
  return fields.filter((_, index) => live[index]);
}

export function clearProtectionForPage(ctx: SessionContext, page: Page): void {
  ctx.protectedPages.delete(page);
  ctx.scriptedPages.delete(page);
}

export function trackPopups(ctx: SessionContext, tab: Page, from: Page): void {
  from.on("popup", (popup) => {
    ctx.popups.set(tab, (ctx.popups.get(tab) ?? new Set<Page>()).add(popup));
    trackPopups(ctx, tab, popup);
  });
}

/** Another document is in the tab. A window it had until now may have put code in this one too,
 * even if it closed since, so the mark of the agent's code outlives it by one document. */
export function startDocument(ctx: SessionContext, page: Page): void {
  ctx.protectedPages.delete(page);
  const popups = ctx.popups.get(page) ?? new Set<Page>();
  if (popups.size === 0) ctx.scriptedPages.delete(page);
  for (const popup of popups) if (popup.isClosed()) popups.delete(popup);
}

/** Lets a tab with code of the agent be filled once it is opened again. */
export async function closeScriptedPopups(ctx: SessionContext, page: Page): Promise<void> {
  if (!ctx.scriptedPages.has(page)) return;
  const popups = ctx.popups.get(page) ?? new Set<Page>();
  for (const popup of popups) {
    await popup.close().catch(() => undefined);
    if (popup.isClosed()) popups.delete(popup);
  }
}

export function leaks(ctx: SessionContext, page: Page, value: string): boolean {
  return containsSecret(value, secretsFor(ctx, page));
}

/** Any page-controlled string that crosses the tool boundary, including titles, URLs and errors.
 * What cannot be masked in place is masked whole. */
export function clean(ctx: SessionContext, page: Page | undefined, value: string): string {
  const secrets = secretsFor(ctx, page);
  const text = redactSecrets(value, secrets);
  return containsSecret(text, secrets) ? MASKED : text;
}

export async function meta(ctx: SessionContext, page: Page): Promise<{ url: string; title: string }> {
  return { url: clean(ctx, page, page.url()), title: clean(ctx, page, await page.title()) };
}

async function boxesHolding(frame: Frame, secrets: ReadonlySet<string>): Promise<Locator[]> {
  const boxes = frame.locator("input, textarea, select");
  const values = await boxes.evaluateAll((all) => all.map((el) => (el as HTMLInputElement).value)).catch(() => []);
  return values.flatMap((value, index) => (containsSecret(value, secrets) ? [boxes.nth(index)] : []));
}

/** True on a filled document and on one where the browser put the values back, as when going back. */
export async function holdsValues(ctx: SessionContext, page: Page): Promise<boolean> {
  if (ctx.protectedPages.has(page)) return true;
  const secrets = secretsFor(ctx, page);
  if (secrets.size === 0) return false;
  const held = await Promise.all(page.frames().map((frame) => boxesHolding(frame, secrets)));
  return held.some((boxes) => boxes.length > 0);
}

/** A tab of the same site can read this one, and a blank tab belongs to the site that opened it. */
export function ranCode(ctx: SessionContext, page: Page, sites: string[]): boolean {
  return [...ctx.scriptedPages].some((other) =>
    other === page || (!other.isClosed() && ["", ...sites].includes(extractBaseDomain(other.url()))));
}

/** What a screenshot must cover: the filled fields, any box holding a value and any text repeating it. */
export async function screenshotMasks(ctx: SessionContext, page: Page): Promise<Locator[]> {
  const masks = (await fieldsFor(ctx, page)).map((field) => field.frame.locator(field.selector));
  const secrets = secretsFor(ctx, page);
  if (secrets.size === 0) return masks;
  for (const frame of page.frames()) {
    masks.push(...(await boxesHolding(frame, secrets)));
    const text = await frame.locator("body").innerText().catch(() => "");
    if (!containsSecret(text, secrets)) continue;
    if (containsSecret(redactSecrets(text, secrets), secrets)) {
      throw new Error("the page shows a protected credential; no screenshot was taken");
    }
    for (const secret of secrets) if (text.includes(secret)) masks.push(frame.getByText(secret));
  }
  return masks;
}
