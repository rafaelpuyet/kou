import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomicSync } from "../../atomic.js";
import { clean } from "./session-protection.js";
import type { SessionContext } from "./session-state.js";

interface SavedTab {
  key: string;
  runKey: string;
  url: string;
  usedAt: number;
  seq: number;
  dormant?: boolean;
}

export interface SavedTabs {
  version: 1;
  seq: number;
  tabSeq: number;
  active: Record<string, string>;
  tabs: SavedTab[];
}

/** The run that owns a tab: primary tabs are keyed by run, extra ones `run::N`. */
export function runKeyForTab(tabKey: string): string {
  const idx = tabKey.lastIndexOf("::");
  if (idx <= 0) return tabKey;
  return /^\d+$/.test(tabKey.slice(idx + 2)) ? tabKey.slice(0, idx) : tabKey;
}

/** Persist URLs, order and active tab of the managed browser; never for an external CDP one. */
export function persist(ctx: SessionContext): void {
  const path = ctx.deps.tabsPath;
  if (path === undefined || ctx.persistMuted || ctx.opts.cdpEndpoint !== undefined) return;
  const tabs: SavedTab[] = [];
  for (const [key, entry] of ctx.pages) {
    if (entry.page.isClosed()) continue;
    let url = "";
    try {
      url = clean(ctx, entry.page, entry.page.url());
    } catch {
      continue;
    }
    tabs.push({ key, runKey: runKeyForTab(key), url, usedAt: entry.usedAt, seq: entry.seq });
  }
  for (const [key, entry] of ctx.dormant) {
    tabs.push({ key, runKey: runKeyForTab(key), url: entry.url, usedAt: entry.usedAt, seq: entry.seq, dormant: true });
  }
  const keys = new Set(tabs.map((tab) => tab.key));
  const active: Record<string, string> = {};
  for (const [runKey, tabKey] of ctx.active) {
    if (keys.has(tabKey)) active[runKey] = tabKey;
  }
  const snapshot: SavedTabs = {
    version: 1,
    seq: ctx.seq,
    tabSeq: ctx.tabSeq,
    active,
    tabs,
  };
  try {
    writeFileAtomicSync(path, JSON.stringify(snapshot));
  } catch {
    // Persistence is best-effort: the browser keeps working without it.
  }
}

export function loadSavedTabs(ctx: SessionContext): SavedTabs | undefined {
  const path = ctx.deps.tabsPath;
  if (path === undefined || !existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    if (raw["version"] !== 1 || !Array.isArray(raw["tabs"])) return undefined;
    const tabs: SavedTab[] = [];
    for (const item of raw["tabs"] as unknown[]) {
      if (typeof item !== "object" || item === null) continue;
      const tab = item as Record<string, unknown>;
      if (
        typeof tab["key"] !== "string" ||
        typeof tab["runKey"] !== "string" ||
        typeof tab["url"] !== "string" ||
        typeof tab["usedAt"] !== "number" ||
        typeof tab["seq"] !== "number"
      ) {
        continue;
      }
      tabs.push({
        key: tab["key"],
        runKey: tab["runKey"],
        url: tab["url"],
        usedAt: tab["usedAt"],
        seq: tab["seq"],
        ...(tab["dormant"] === true ? { dormant: true } : {}),
      });
    }
    const active: Record<string, string> = {};
    const rawActive = raw["active"];
    if (typeof rawActive === "object" && rawActive !== null) {
      for (const [runKey, tabKey] of Object.entries(rawActive as Record<string, unknown>)) {
        if (typeof tabKey === "string") active[runKey] = tabKey;
      }
    }
    const seq = typeof raw["seq"] === "number" ? raw["seq"] : 0;
    const tabSeq = typeof raw["tabSeq"] === "number" ? raw["tabSeq"] : 0;
    return { version: 1, seq, tabSeq, active, tabs };
  } catch {
    return undefined;
  }
}
