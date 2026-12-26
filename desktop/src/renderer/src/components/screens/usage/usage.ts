import type { UsageTotals } from "../../../api/models";
import { intlLocale } from "../../../lib/format";

export const PARTS = ["fresh", "read", "output", "write"] as const;
export type UsagePart = (typeof PARTS)[number];

export const PART_LABEL = {
  fresh: "settings.usageFresh",
  read: "settings.usageCacheRead",
  output: "settings.usageOutputTokens",
  write: "settings.usageCacheWrite",
} as const;

/** Input tokens already include what was read from and written to the cache. */
export function usageParts(totals: UsageTotals): Record<UsagePart, number> {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = totals;
  return {
    fresh: Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens),
    read: cacheReadTokens,
    output: outputTokens,
    write: cacheWriteTokens,
  };
}

export function totalTokens(totals: UsageTotals): number {
  return PARTS.reduce((sum, part) => sum + usageParts(totals)[part], 0);
}

export function addTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    requests: a.requests + b.requests,
    ok: a.ok + b.ok,
    failed: a.failed + b.failed,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** Merges the entries that share a key and keeps their order. */
export function groupTotals<T extends UsageTotals>(rows: T[], keyOf: (row: T) => string): Array<[string, UsageTotals]> {
  const groups = new Map<string, UsageTotals>();
  for (const row of rows) {
    const key = keyOf(row);
    const current = groups.get(key);
    groups.set(key, current ? addTotals(current, row) : row);
  }
  return [...groups];
}

export function compactNumber(value: number, locale: "en" | "es"): string {
  return new Intl.NumberFormat(intlLocale(locale), { notation: "compact", maximumSignificantDigits: 3 }).format(value);
}

export function percent(value: number, total: number, locale: "en" | "es"): string {
  return new Intl.NumberFormat(intlLocale(locale), { style: "percent", maximumFractionDigits: 0 }).format(
    total > 0 ? value / total : 0,
  );
}
