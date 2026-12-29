import type { Page } from "patchright";
import { FIND_SCRIPT, type FoundElement } from "./find-script.js";
import { prepareFrame } from "../../vault/detector.js";
import { MASKED } from "./redaction.js";
import { ensurePage } from "./session-lifecycle.js";
import { fieldsFor, hasSecrets, leaks, meta } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";
import { MAIN_RUN, MAX_REFS, type FindResult, type FoundRef, type RefTarget } from "./types.js";

const LABEL_CHARS = 90;

function mask(ctx: SessionContext, page: Page, item: FoundElement): void {
  const labelHit = leaks(ctx, page, item.label);
  const valueHit = item.value !== undefined && leaks(ctx, page, item.value);
  item.label = labelHit ? "[protected]" : item.label.slice(0, LABEL_CHARS);
  if (valueHit) item.value = MASKED;
  if (labelHit || valueHit) item.protected = true;
}

/** The last `find` becomes the set `act` can resolve. */
export async function find(
  ctx: SessionContext,
  what = "",
  limit = 40,
  key = MAIN_RUN,
): Promise<FindResult> {
  const page = await ensurePage(ctx, key);
  const map = new Map<string, RefTarget>();
  const refs: FoundRef[] = [];
  let total = 0;
  const frames = page.frames();
  const protectedFields = await fieldsFor(ctx, page);
  // On a filled page the filter runs here, over masked text: matching inside the page would tell
  // whether a hidden value contains the words asked for.
  const guarded = hasSecrets(ctx, page);
  const wanted = what.trim().toLowerCase();
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    try {
      if (index > 0) await prepareFrame(frame);
      const found = await frame.evaluate(FIND_SCRIPT, {
        what: guarded ? "" : what,
        limit: guarded ? 5_000 : MAX_REFS,
        // Cut after masking: half a value would no longer be recognised.
        labelChars: guarded ? 10_000 : LABEL_CHARS,
        covered: protectedFields.filter((field) => field.frame === frame).map((field) => field.selector),
      }, { isolatedContext: false });
      for (const item of found.items) mask(ctx, page, item);
      const items = guarded
        ? found.items.filter((item) => [item.label, item.role, item.tag, item.value ?? ""].join(" ").toLowerCase().includes(wanted))
        : found.items;
      total += guarded ? items.length : found.total;
      for (const item of items) {
        if (refs.length >= limit) break;
        const ref = `e${refs.length + 1}`;
        map.set(ref, { selector: item.selector, frameIndex: index, label: item.label, protected: item.protected === true });
        refs.push({
          ...item,
          ref,
          ...(index > 0 ? { frame: index } : {}),
        });
      }
    } catch {
      // A frame that cannot be evaluated (detached, sandboxed) is not a dead end.
    }
  }
  ctx.refs.set(key, map);
  return { ...(await meta(ctx, page)), refs, truncated: total > refs.length };
}
