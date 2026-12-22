import { describe, expect, it } from "vitest";
import { en } from "../../src/renderer/src/i18n/en";
import { es } from "../../src/renderer/src/i18n/es";
import { resolveLocale, translate } from "../../src/renderer/src/i18n/index";

describe("i18n", () => {
  it("keeps both catalogs complete and in sync", () => {
    const keys = Object.keys(en).sort();
    expect(Object.keys(es).sort()).toEqual(keys);
    for (const key of keys) {
      expect(en[key as keyof typeof en].trim().length, `en ${key}`).toBeGreaterThan(0);
      expect(es[key as keyof typeof es].trim().length, `es ${key}`).toBeGreaterThan(0);
    }
  });

  it("resolves the system locale to Spanish only for Spanish systems", () => {
    expect(resolveLocale("system", "es-AR")).toBe("es");
    expect(resolveLocale("system", "es-ES")).toBe("es");
    expect(resolveLocale("system", "en-US")).toBe("en");
    expect(resolveLocale("system", "pt-BR")).toBe("en");
    expect(resolveLocale("es", "en-US")).toBe("es");
    expect(resolveLocale("en", "es-AR")).toBe("en");
  });

  it("interpolates parameters and falls back to English keys", () => {
    expect(translate("es", "chat.selectedCount", { count: 3 })).toBe("3 seleccionados");
    expect(translate("en", "chat.selectedCount", { count: 3 })).toBe("3 selected");
    expect(translate("es", "error.401").length).toBeGreaterThan(0);
  });
});
