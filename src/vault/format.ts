// Maps a stored credential value to what a field accepts. Card expiry is the ambiguous one:
// selects list months/years in the page's own language, inputs expect "MM/YY", "MM/YYYY", "MMYY".
import type { DetectedField } from "./detector.js";

export interface StoredValue {
  month: number;
  year: number;
}

// English + Spanish + Portuguese + German; short forms first per month, matched accent/case-free.
const MONTH_ALIASES: Record<number, string[]> = {
  1: ["jan", "january", "ene", "enero", "janeiro", "januar"],
  2: ["feb", "february", "febrero", "fevereiro", "februar"],
  3: ["mar", "march", "marzo", "marco", "marz", "maerz"],
  4: ["apr", "april", "abril"],
  5: ["may", "mayo", "mai", "maio"],
  6: ["jun", "june", "junio", "junho", "juni"],
  7: ["jul", "july", "julio", "julho", "juli"],
  8: ["aug", "august", "agosto"],
  9: ["sep", "sept", "september", "septiembre", "setiembre", "set", "setembro"],
  10: ["oct", "october", "octubre", "out", "outubro", "okt", "oktober"],
  11: ["nov", "november", "noviembre", "novembro"],
  12: ["dec", "december", "diciembre", "dez", "dezembro"],
};

function fold(v: string): string {
  return v.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** The option value naming the stored month. */
export function matchMonthOption(month: number, options: Array<{ value: string; label: string }>): string | null {
  const candidates = new Set<string>([String(month), pad2(month), ...(MONTH_ALIASES[month] ?? [])].map(fold));
  for (const option of options) {
    if (candidates.has(fold(option.value)) || candidates.has(fold(option.label))) return option.value;
  }
  return null;
}

/** The option value naming the stored year. */
export function matchYearOption(year: number, options: Array<{ value: string; label: string }>): string | null {
  const candidates = new Set<string>([String(year), pad2(year % 100)].map(fold));
  for (const option of options) {
    if (candidates.has(fold(option.value)) || candidates.has(fold(option.label))) return option.value;
  }
  return null;
}

function pickSeparator(hint: string): string {
  if (hint.trim() === "") return "/";
  const rest = hint.replace(/mm|yyyy|yy|aaaa|aa/g, "");
  if (rest.includes("/")) return /\s+\/\s+/.test(rest) ? " / " : "/";
  if (rest.includes("-")) return /\s+-\s+/.test(rest) ? " - " : "-";
  if (rest.includes(".")) return ".";
  return rest.trim() === "" ? "" : " ";
}

export function formatValue(stored: StoredValue, field: DetectedField): string {
  if (field.fieldType !== "card-expiry") return "";
  const month = stored.month;
  const year = stored.year;

  if (field.inputType === "select") {
    const options = field.options ?? [];
    if (month !== undefined) {
      const m = matchMonthOption(month, options);
      if (m !== null) return m;
    }
    if (year !== undefined) {
      const y = matchYearOption(year, options);
      if (y !== null) return y;
    }
    return "";
  }

  const hint = `${field.placeholder ?? ""} ${field.pattern ?? ""}`.toLowerCase();
  const placeholder = (field.placeholder ?? "").trim().toLowerCase();
  const monthText = month === undefined ? "" : pad2(month);
  const twoDigit = year === undefined ? "" : pad2(year % 100);
  const fourDigit = year === undefined ? "" : String(year);
  if (field.part === "month") return monthText;
  if (field.part === "year") return field.maxLength === 2 || /^(yy|aa)$/.test(placeholder) ? twoDigit : fourDigit;
  // Split month/year inputs announce themselves with a bare placeholder.
  if (placeholder === "mm" || placeholder === "mes") return monthText;
  if (/^(yy|aa)$/.test(placeholder)) return twoDigit;
  if (/^(yyyy|aaaa)$/.test(placeholder)) return fourDigit;

  const useFour = /(yyyy|aaaa)/.test(hint) || /\{\s*4\s*\}/.test(hint);
  return `${monthText}${pickSeparator(hint)}${useFour ? fourDigit : twoDigit}`;
}
