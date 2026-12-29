import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { en, type Catalog, type MessageKey } from "./en";
import { es } from "./es";

export type Locale = "en" | "es";

const catalogs: Record<Locale, Catalog> = { en, es };

let activeLocale: Locale = "en";

export const currentLocale = (): Locale => activeLocale;

/** Translates with the language currently shown, for code outside React components. */
export function translateNow(key: MessageKey, params?: Record<string, string | number>): string {
  return translate(activeLocale, key, params);
}

export function resolveLocale(pref: "system" | Locale, systemLocale: string): Locale {
  if (pref === "en" || pref === "es") return pref;
  return systemLocale.toLowerCase().startsWith("es") ? "es" : "en";
}

export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  let value: string = catalogs[locale][key] ?? en[key] ?? key;
  if (params) {
    for (const [name, replacement] of Object.entries(params)) {
      value = value.replaceAll(`{${name}}`, String(replacement));
    }
  }
  return value;
}

interface I18nValue {
  locale: Locale;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nValue>({
  locale: "en",
  t: (key, params) => translate("en", key, params),
});

export function I18nProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  activeLocale = locale;
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const value = useMemo<I18nValue>(
    () => ({ locale, t: (key, params) => translate(locale, key, params) }),
    [locale],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}

export type { MessageKey };
