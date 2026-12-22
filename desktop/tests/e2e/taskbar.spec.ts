import type { KouBridge } from "../../src/shared/types";
import { expect, test } from "@playwright/test";
import { launchApp } from "./helpers";

test("shows independent native unread and work indicators on Windows", async () => {
  test.skip(process.platform !== "win32", "Windows taskbar");
  const launched = await launchApp({
    prefs: { hostEnabled: false, notifications: false, language: "es" },
    env: { KOU_PREVIEW: "shell" },
  });
  try {
    const { app, page } = launched;
    await page.waitForSelector(".shell-title");
    const icons = await app.evaluate(({ BrowserWindow, Tray, nativeImage, app }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes("#shell"),
      );
      if (!win) throw new Error("Missing shell");
      const seen: string[] = [];
      Object.assign(globalThis, { kouIndicators: seen });
      const overlay = win.setOverlayIcon.bind(win);
      win.setOverlayIcon = (image, hint) => {
        seen.push(`badge=${image?.isEmpty() === false ? hint : "none"}`);
        overlay(image, hint);
      };
      const progress = win.setProgressBar.bind(win);
      win.setProgressBar = (value, options) => {
        seen.push(`progress=${options?.mode}`);
        progress(value, options);
      };
      const setImage = Tray.prototype.setImage;
      Tray.prototype.setImage = function (image) {
        if (typeof image !== "string") seen.push(`tray=${image.toDataURL()}`);
        setImage.call(this, image);
      };
      return ["normal.ico", "dot.ico"].map((file) => {
        const image = nativeImage.createFromPath(`${app.getAppPath()}/resources/tray/${file}`);
        if (image.isEmpty()) throw new Error(file);
        return image.toDataURL();
      });
    });
    expect(icons[0]).not.toBe(icons[1]);
    for (const [working, unread, attention] of [
      [true, 0, 0],
      [true, 3, 0],
      [false, 3, 0],
      [false, 3, 1],
      [false, 0, 0],
    ] as const) {
      await page.evaluate(
        ([busy, count, needs]) =>
          (window as unknown as { kou: KouBridge }).kou.tray.setState(busy, count, needs),
        [working, unread, attention] as const,
      );
      const indicators = await app.evaluate(() =>
        (globalThis as unknown as { kouIndicators: string[] }).kouIndicators.slice(-3),
      );
      const description = attention
        ? working
          ? `Requiere tu atención · Trabajando… · ${unread} notificaciones sin leer`
          : `Requiere tu atención · ${unread} notificaciones sin leer`
        : unread
          ? working
            ? `Trabajando… · ${unread} notificaciones sin leer`
            : `${unread} notificaciones sin leer`
          : working
            ? "Trabajando…"
            : "";
      expect(indicators[0]).toBe(
        attention || unread ? `badge=${description}` : "badge=none",
      );
      expect(indicators[1]).toBe(working ? "progress=indeterminate" : "progress=none");
      expect(indicators[2] === `tray=${icons[unread || attention ? 1 : 0]}`).toBe(true);
    }
  } finally {
    await launched.close();
  }
});
