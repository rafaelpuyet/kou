import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KouBridge } from "../../src/shared/types";
import { freshDir } from "./harness";
import { expect, test } from "@playwright/test";
import { capture, launchApp, settle } from "./helpers";

const THEMES = ["light", "dark"] as const;
const SIZES = [
  { width: 1440, height: 900 },
  { width: 900, height: 700 },
];

for (const theme of THEMES) {
  for (const size of SIZES) {
    test(`empty shell in ${theme} at ${size.width}x${size.height}`, async () => {
      const launched = await launchApp({
        prefs: { theme, language: "es" },
        bounds: { width: size.width, height: size.height, x: 24, y: 24 },
        env: { KOU_PREVIEW: "shell" },
      });
      try {
        const { page } = launched;
        await page.waitForSelector(`html[data-theme="${theme}"]`);
        await page.waitForSelector(".shell-title");
        await settle(page);

        await expect(page.locator(".shell-title")).toHaveText("Cuéntale algo a Kou.");
        await expect(page.locator(".shell-subtitle")).toHaveText("Escribe o graba una nota de voz.");
        const background = await page.evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
        );
        expect(background).toBe(theme === "light" ? "#efefef" : "#141414");

        const isolated = await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          return typeof w.kou === "object" && w.require === undefined && w.process === undefined;
        });
        expect(isolated).toBe(true);

        await capture(page, `shell-${theme}-${size.width}`);
      } finally {
        await launched.close();
      }
    });
  }
}

test("profile navigation survives a cold offline start and window resizing", async () => {
  const userData = freshDir("kou-layout-");
  writeFileSync(join(userData, "instances.json"), JSON.stringify({
    instances: [{ id: "desk", name: "Home", baseUrl: "http://127.0.0.1:9", mode: "remote", createdAt: 1 }],
    activeId: "desk",
  }));
  const { app, page, close } = await launchApp({
    userData,
    prefs: { language: "en", hostEnabled: false },
    bounds: { width: 760, height: 600, x: 20, y: 20 },
  });
  const open = async (name: string) => {
    const toggle = page.locator(".sidebar-toggle");
    if (await toggle.isVisible()) await toggle.click();
    await page.locator(".sidebar-tools").getByRole("button", { name, exact: true }).click();
  };
  try {
    page.setDefaultTimeout(5000);
    await page.locator(".app-shell").waitFor();
    await page.evaluate(async () => {
      const bridge = (window as unknown as { kou: KouBridge }).kou;
      await bridge.instances.add({
        name: "Work", baseUrl: "http://127.0.0.1:8797", mode: "remote", token: "test-only",
      });
    });
    let offline = true;
    await page.route("http://127.0.0.1:8797/**", async (route) => {
      if (offline) return route.abort("internetdisconnected");
      const path = new URL(route.request().url()).pathname;
      if (path === "/pending") {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await route.fulfill({ json: { events: [], cursor: 0 } }).catch(() => undefined);
        return;
      }
      const json = path === "/sessions" ? { sessions: [{ id: "s", name: "Work", default: true }] }
        : path === "/todos" ? { items: Array.from({ length: 45 }, (_, i) => ({
            id: String(i + 1), title: `Review ${"x".repeat(90)}`, content: "Notes", due: "2026-10-01",
          })) }
        : path === "/integrations/google" ? {
            available: true, connected: true, email: "test@example.com", scopes: [], redirectUri: "",
          }
        : { messages: [], cursor: 0 };
      await route.fulfill({ json });
    });
    await page.reload();
    await page.locator(".app-shell").waitFor();
    await open("Routines");
    await expect(page.locator(".routines-state [role=alert]")).toContainText("Could not connect");
    await page.locator(".routines-back").click();
    await open("Tasks");
    await expect(page.locator(".tasks-screen .routines-state [role=alert]")).toContainText("Could not connect");
    await page.keyboard.press("Escape");
    offline = false;
    await page.locator(".presence:not(.is-offline)").first().waitFor({ state: "attached", timeout: 8000 });
    await open("Tasks");
    await expect(page.locator(".tasks-screen")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(".task-row")).toHaveCount(45);
    await settle(page);
    await capture(page, "tasks-compact");
    await page.locator(".task-row").last().scrollIntoViewIfNeeded();
    await expect(page.locator(".task-row").last()).toBeInViewport();
    await expect(page.locator(".tasks-screen .routines-header")).toBeInViewport();
    expect(await page.locator(".tasks-screen").evaluate((screen) => screen.scrollWidth <= screen.clientWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await open("Integrations");
    const services = page.locator(".integrations-service");
    await expect(services).toHaveCount(3);
    await expect(services.filter({ hasText: "Google Calendar" }).locator(".integrations-badge"))
      .toHaveText("Available");
    await expect(services.filter({ hasText: "Gmail" }).locator(".integrations-badge"))
      .toHaveText("Available");
    await expect(services.filter({ hasText: "Google Drive" }).locator(".integrations-badge"))
      .toHaveText("Coming soon");
    await expect(page.locator(".integrations-list button, .integrations-list select")).toHaveCount(0);
    await capture(page, "integrations-compact");
    await page.locator(".integrations-back").click();
    await open("Settings");
    for (const width of [760, 1080]) {
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]!.setSize(w, 600), width);
      await settle(page);
      for (const id of ["memory", "desktop", "server", "appearance"]) {
        const item = page.locator(`[aria-controls="settings-${id}"]`);
        await item.click();
        await expect(item).toHaveAttribute("aria-current", "true");
        await expect(item).toBeInViewport();
        await expect(page.locator(`#settings-${id}`)).toBeVisible();
        await expect(page.locator(".settings-card:visible")).toHaveCount(1);
      }
    }
  } finally {
    await close();
    rmSync(userData, { recursive: true, force: true });
  }
});
