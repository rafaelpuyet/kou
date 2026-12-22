import type { Page } from "patchright";
import { installProtectionInPage, OVERLAY_CSS, PROTECTION_STATE_KEY } from "../../vault/protection.js";
import type { DetectedField } from "../../vault/detector.js";
import { containsSecret, redactSecrets, secretVariants } from "./redaction.js";
import type { SessionContext } from "./session-state.js";

/** Called by the vault after injection: from here on these values never cross the tool. */
export function registerProtection(
  ctx: SessionContext,
  fields: DetectedField[],
  values: string[],
  page?: Page,
): void {
  ctx.protectedFields = fields;
  ctx.protectedPage = page;
  for (const value of values) {
    for (const variant of secretVariants(value)) ctx.protectedSecrets.add(variant);
  }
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

export function leaks(ctx: SessionContext, value: string): boolean {
  return containsSecret(value, ctx.protectedSecrets);
}

export function redacted(ctx: SessionContext, value: string): string {
  return redactSecrets(value, ctx.protectedSecrets);
}

/** Any page-controlled string that crosses the tool boundary, including the title and URL. */
export function clean(ctx: SessionContext, value: string): string {
  return leaks(ctx, value) ? redacted(ctx, value) : value;
}

export async function meta(ctx: SessionContext, page: Page): Promise<{ url: string; title: string }> {
  return { url: clean(ctx, page.url()), title: clean(ctx, await page.title()) };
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
