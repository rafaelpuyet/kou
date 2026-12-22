import { primarySkillDir } from "../skills/locate.js";
import { pruneSkills } from "../skills/curator.js";
import { log } from "../logger.js";

export function startCurator(rawConfig: unknown, skillsDirs: string[]) {
  // Passive curator (deterministic, no LLM): archives unused, reactivates used;
  // never deletes. Runs on startup and every `curator.everyHours`.
  const curatorCfg = (() => {
    const c = (rawConfig as Record<string, unknown> | null)?.["curator"];
    const num = (v: unknown, d: number): number =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
    if (typeof c !== "object" || c === null)
      return { staleAfterDays: 14, archiveAfterDays: 30, everyHours: 168 };
    const r = c as Record<string, unknown>;
    return {
      staleAfterDays: num(r["staleAfterDays"], 14),
      archiveAfterDays: num(r["archiveAfterDays"], 30),
      everyHours: num(r["everyHours"], 168),
    };
  })();
  const runCurator = (): void => {
    void pruneSkills(primarySkillDir(skillsDirs), {
      staleAfterDays: curatorCfg.staleAfterDays,
      archiveAfterDays: curatorCfg.archiveAfterDays,
    })
      .then((r) => {
        if (r.markedStale.length > 0 || r.archived.length > 0 || r.reactivated.length > 0) {
          log.info(
            `[curator] stale=${r.markedStale.length} archived=${r.archived.length} reactivated=${r.reactivated.length}`,
          );
        }
      })
      .catch(() => undefined);
  };
  runCurator();
  const curatorTimer = setInterval(runCurator, Math.max(1, curatorCfg.everyHours) * 60 * 60 * 1000);
  curatorTimer.unref();
  return { runCurator, stop: () => clearInterval(curatorTimer) };
}

export type CuratorWiring = ReturnType<typeof startCurator>;
