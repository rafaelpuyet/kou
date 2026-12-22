import { processEnv } from "../../env.js";

/** Where search results come from. A missing part is not sent, so the engine decides. */
export interface Market {
  language?: string;
  region?: string;
}

const REGION_RE = /^[a-z]{2}$/i;
const regionByTimeZone = new Map<string, string | undefined>();

function languageOf(region: string): string | undefined {
  return new Intl.Locale(`und-${region}`).maximize().language;
}

/** `KOU_SEARCH_MARKET`, country first: `CL`, `cl-CL` and `cl-es` are all Chile in Spanish. */
export function parseMarket(value: string): Market | undefined {
  const [region = "", language = ""] = value.trim().toLowerCase().split("-");
  if (!REGION_RE.test(region)) return undefined;
  const spoken = REGION_RE.test(language) && language !== region ? language : languageOf(region);
  return { region, ...(spoken !== undefined ? { language: spoken } : {}) };
}

/** The only country whose main zones include this one; none for UTC or an unknown zone. */
function regionOfTimeZone(timeZone: string): string | undefined {
  if (regionByTimeZone.has(timeZone)) return regionByTimeZone.get(timeZone);
  const names = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
  const regions = new Set<string>();
  for (let code = 0; code < 26 * 26; code += 1) {
    const id = String.fromCharCode(65 + Math.floor(code / 26), 65 + (code % 26));
    if (names.of(id) === undefined) continue;
    const locale = new Intl.Locale(`und-${id}`) as Intl.Locale & { timeZones?: string[]; getTimeZones?: () => string[] | undefined };
    // A property in Node 22 and a method in later versions.
    const zones = locale.getTimeZones?.() ?? locale.timeZones;
    // The locale canonicalizes retired codes, so they count once.
    if (locale.region !== undefined && zones?.includes(timeZone) === true) regions.add(locale.region);
  }
  const region = regions.size === 1 ? [...regions][0]?.toLowerCase() : undefined;
  regionByTimeZone.set(timeZone, region);
  return region;
}

/** The person's own market: the country they are in, from the time zone, and the locale's when the
 *  zone names none. The language is always the locale's: Spanish from Spain is common in Chile. */
export function systemMarket(
  system: { locale: string; timeZone: string } = Intl.DateTimeFormat().resolvedOptions(),
  env: NodeJS.ProcessEnv = processEnv(),
  platform: string = process.platform,
): Market {
  // The runtime reports an unset or `C` locale as plain `en-US`, so the environment tells them apart.
  const generic = /posix/i.test(system.locale) ||
    (platform !== "win32" && /^(?:c|posix)?(?:\.|$)/i.test(env["LC_ALL"] || env["LC_MESSAGES"] || env["LANG"] || ""));
  const locale = generic ? undefined : new Intl.Locale(system.locale);
  const region = regionOfTimeZone(system.timeZone) ??
    (locale?.region !== undefined && REGION_RE.test(locale.region) ? locale.region.toLowerCase() : undefined);
  const language = locale?.language ?? (region !== undefined ? languageOf(region) : undefined);
  return { ...(language !== undefined ? { language } : {}), ...(region !== undefined ? { region } : {}) };
}

export function searchMarket(): Market {
  return parseMarket(processEnv()["KOU_SEARCH_MARKET"] ?? "") ?? systemMarket();
}
