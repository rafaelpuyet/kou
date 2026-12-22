import { useEffect, useState } from "react";
import type { ThemePref } from "../../../shared/types";
import { I18nProvider, resolveLocale, type Locale } from "../i18n";
import { getBridge } from "../lib/bridge";
import { useResolvedTheme } from "../theme";
import { CaptureEditor } from "./CaptureEditor";

export function CaptureEditorApp() {
  const [locale, setLocale] = useState<Locale>("en");
  const [theme, setTheme] = useState<ThemePref>("system");
  useEffect(() => {
    const kou = getBridge();
    if (!kou) return;
    let cancelled = false;
    void Promise.all([kou.prefs.get(), kou.app.info()])
      .then(([prefs, info]) => {
        if (cancelled) return;
        setTheme(prefs.theme);
        setLocale(resolveLocale(prefs.language, info.locale));
      })
      .catch(() => undefined);
    const unsubscribe = kou.onEvent((event) => {
      if (event.type === "prefs") setTheme(event.prefs.theme);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useResolvedTheme(theme);

  return (
    <I18nProvider locale={locale}>
      <CaptureEditor />
    </I18nProvider>
  );
}
