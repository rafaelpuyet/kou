import { FIND_SCRIPT } from "./find-script.js";
import { MASKED } from "./redaction.js";
import { ensurePage } from "./session-lifecycle.js";
import { fieldsFor, leaks, meta, reinforce } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";
import { MAIN_RUN, MAX_REFS, type FindResult, type FoundRef, type RefTarget } from "./types.js";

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
  const protectedFields = fieldsFor(ctx, page);
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    try {
      const found = await frame.evaluate(FIND_SCRIPT, { what, limit: MAX_REFS }, { isolatedContext: false });
      total += found.total;
      for (const item of found.items) {
        if (refs.length >= limit) break;
        const ref = `e${refs.length + 1}`;
        const protectedField =
          item.protected === true || protectedFields.some((field) => field.selector === item.selector);
        map.set(ref, { selector: item.selector, frameIndex: index, label: item.label, protected: protectedField });
        refs.push({
          ...item,
          ref,
          ...(protectedField ? { protected: true } : {}),
          ...(index > 0 ? { frame: index } : {}),
        });
      }
    } catch {
      // A frame that cannot be evaluated (detached, sandboxed) is not a dead end.
    }
  }
  ctx.refs.set(key, map);
  for (const item of refs) {
    const labelHit = leaks(ctx, page, item.label);
    const valueHit = item.value !== undefined && leaks(ctx, page, item.value);
    if (labelHit) item.label = "[protected]";
    if (valueHit || (item.protected === true && item.value !== undefined)) item.value = MASKED;
    if (labelHit || valueHit) item.protected = true;
  }
  await reinforce(ctx, page);
  return { ...(await meta(ctx, page)), refs, truncated: total > refs.length };
}
