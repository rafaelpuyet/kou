import { useEffect, useState } from "react";
import { I18nProvider, resolveLocale, type Locale } from "../i18n";
import { getBridge } from "../lib/bridge";
import { DictationWidget } from "./widget/DictationWidget";

export function DictationApp() {
  const [locale, setLocale] = useState<Locale>("en");

  useEffect(() => {
    const kou = getBridge();
    if (!kou) return;
    let cancelled = false;
    void Promise.all([kou.prefs.get(), kou.app.info()])
      .then(([prefs, info]) => {
        if (!cancelled) setLocale(resolveLocale(prefs.language, info.locale));
      })
      .catch(() => undefined);
    const unsubscribe = kou.onEvent((event) => {
      if (event.type !== "prefs") return;
      void kou.app
        .info()
        .then((info) => {
          if (!cancelled) setLocale(resolveLocale(event.prefs.language, info.locale));
        })
        .catch(() => undefined);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return (
    <I18nProvider locale={locale}>
      <DictationWidget />
    </I18nProvider>
  );
}
