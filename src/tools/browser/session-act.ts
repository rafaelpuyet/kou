import { basename } from "node:path";
import type { Dialog, Frame, Page } from "patchright";
import { MASKED } from "./redaction.js";
import { ensurePage } from "./session-lifecycle.js";
import { clean, fieldsFor, holdPage, leaks, meta } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";
import { MAIN_RUN, MAX_ACT_STEPS, type ActStep, type ActStepResult } from "./types.js";

/** Part of a filled value pasted elsewhere would no longer be recognised as the value. */
const CLIPBOARD_KEYS = /^(control|controlormeta|meta)\+(.*\+)?(c|x|keyc|keyx|insert)$|^shift\+delete$/i;

/** Runs one or more interactions in order; each step reports what changed. */
export async function act(
  ctx: SessionContext,
  steps: ActStep[],
  key = MAIN_RUN,
  onError: "stop" | "continue" = "stop",
): Promise<{
  url: string;
  title: string;
  steps: ActStepResult[];
}> {
  if (steps.length === 0) throw new Error("act requires at least one step");
  if (steps.length > MAX_ACT_STEPS) throw new Error(`act accepts at most ${MAX_ACT_STEPS} steps`);
  const page = await ensurePage(ctx, key);
  const results: ActStepResult[] = [];
  for (const step of steps) {
    try {
      results.push(await runStep(ctx, page, step, key));
    } catch (error) {
      results.push({
        do: step.do,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      if (onError === "stop") break;
    }
  }
  for (const result of results) {
    if (result.value !== undefined && leaks(ctx, page, result.value)) {
      result.value = MASKED;
      result.protected = true;
    }
    // The browser quotes the element it failed on, value included.
    if (result.error !== undefined) result.error = clean(ctx, page, result.error);
    if (result.dialog !== undefined) result.dialog.message = clean(ctx, page, result.dialog.message);
  }
  return { ...(await meta(ctx, page)), steps: results };
}

function frameAt(page: Page, index: number): Frame {
  const frame = page.frames()[index];
  if (frame === undefined) throw new Error(`frame ${index} is gone; call find again`);
  return frame;
}

async function targetFor(
  ctx: SessionContext,
  step: ActStep,
  key: string,
  page: Page,
): Promise<{ selector?: string; frameIndex: number; at?: { x: number; y: number }; protected?: boolean }> {
  if (step.at !== undefined) return { frameIndex: 0, at: step.at };
  if (step.ref !== undefined) {
    const hit = ctx.refs.get(key)?.get(step.ref);
    if (hit === undefined) throw new Error(`unknown ref ${step.ref}; call find again`);
    return { selector: hit.selector, frameIndex: hit.frameIndex, protected: hit.protected === true };
  }
  if (step.selector !== undefined && step.selector.trim() !== "") {
    const { selector } = step;
    const matches = (await fieldsFor(ctx, page)).map((field) =>
      field.handle.evaluate((el, css) => (el as Element).matches(css), selector).catch(() => false));
    return { selector, frameIndex: 0, protected: (await Promise.all(matches)).includes(true) };
  }
  throw new Error(`act '${step.do}' requires ref, selector or at`);
}

async function withDialog(
  page: Page,
  dialog: "accept" | "dismiss" | undefined,
  text: string | undefined,
  action: () => Promise<void>,
): Promise<{ type: string; message: string; accepted: boolean } | undefined> {
  let seen: { type: string; message: string; accepted: boolean } | undefined;
  const handler = async (d: Dialog): Promise<void> => {
    const accepted = dialog === "accept";
    seen = { type: d.type(), message: d.message(), accepted };
    try {
      if (accepted) await d.accept(text);
      else await d.dismiss();
    } catch {
      // the page closed the dialog before we answered
    }
  };
  page.on("dialog", handler);
  try {
    await action();
    await page.waitForTimeout(100);
  } finally {
    page.off("dialog", handler);
  }
  return seen;
}

async function runStep(
  ctx: SessionContext,
  page: Page,
  step: ActStep,
  key: string,
): Promise<ActStepResult> {
  if (step.do === "back") {
    holdPage(ctx, page);
    await page.goBack();
    return { do: step.do, ok: true };
  }
  if (step.do === "press") {
    if (ctx.protectedPages.has(page) && CLIPBOARD_KEYS.test(step.value ?? "")) {
      throw new Error("copying is closed while a credential is filled on this page");
    }
    await page.keyboard.press(step.value ?? "Enter");
    return { do: step.do, ok: true };
  }
  if (
    step.do === "scroll" &&
    step.ref === undefined &&
    step.selector === undefined &&
    step.at === undefined
  ) {
    await page.evaluate((pixels) => window.scrollBy(0, pixels), step.amount ?? 800, { isolatedContext: false });
    await page.waitForTimeout(300);
    const [scrollY, height] = await page.evaluate(
      () => [window.scrollY, document.documentElement.scrollHeight],
      undefined,
      { isolatedContext: false },
    );
    return { do: step.do, ok: true, value: `${scrollY}/${height}` };
  }

  const target = await targetFor(ctx, step, key, page);
  if (
    target.protected === true &&
    (step.do === "fill" || step.do === "select" || step.do === "upload")
  ) {
    throw new Error("protected field: the vault fills it; the agent cannot read or replace it");
  }
  const frame = target.frameIndex === 0 ? undefined : frameAt(page, target.frameIndex);
  const locator =
    frame !== undefined && target.selector !== undefined
      ? frame.locator(target.selector)
      : undefined;

  switch (step.do) {
    case "click": {
      const dialog = await withDialog(page, step.dialog, step.dialogText, async () => {
        if (target.at !== undefined) await page.mouse.click(target.at.x, target.at.y);
        else if (locator !== undefined) await locator.click();
        else await page.click(target.selector ?? "");
      });
      return { do: step.do, ok: true, ...(dialog !== undefined ? { dialog } : {}) };
    }
    case "fill": {
      const value = step.value ?? "";
      if (locator !== undefined) await locator.fill(value);
      else await page.fill(target.selector ?? "", value);
      const read =
        locator !== undefined
          ? await locator.inputValue().catch(() => value)
          : await page.inputValue(target.selector ?? "").catch(() => value);
      return { do: step.do, ok: true, value: read };
    }
    case "select": {
      const value = step.value ?? "";
      if (locator !== undefined) await locator.selectOption(value);
      else await page.selectOption(target.selector ?? "", value);
      return { do: step.do, ok: true, value };
    }
    case "upload": {
      const value = step.value ?? "";
      if (locator !== undefined) await locator.setInputFiles(value);
      else await page.setInputFiles(target.selector ?? "", value);
      return { do: step.do, ok: true, value: basename(value) };
    }
    case "hover": {
      if (locator !== undefined) await locator.hover();
      else await page.hover(target.selector ?? "");
      return { do: step.do, ok: true };
    }
    case "scroll": {
      if (target.at !== undefined) {
        await page.mouse.wheel(0, step.amount ?? 800);
      } else if (locator !== undefined) {
        await locator.scrollIntoViewIfNeeded();
      } else {
        await page.locator(target.selector ?? "").scrollIntoViewIfNeeded();
      }
      return { do: step.do, ok: true };
    }
    default:
      throw new Error(`unsupported act: ${String(step.do)}`);
  }
}
