import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { capture, launchApp, settle, waitForCapturePage } from "./helpers";
import {
  createHarnessDir,
  freshDir,
  harnessEnv,
  removeHarnessDir,
} from "./harness";

const enabled = process.env.KOU_VISUAL === "1";
let harnessDir = "";

test.beforeAll(() => {
  if (enabled) harnessDir = createHarnessDir();
});

test.afterAll(() => {
  if (enabled) removeHarnessDir(harnessDir);
});

async function resize(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) win.setSize(size.width, size.height);
    },
    { width, height },
  );
  await new Promise((done) => setTimeout(done, 500));
}

async function openSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings" }).click();
  await page.locator(".settings-screen").waitFor({ state: "visible" });
  await page.waitForTimeout(600);
}

async function closeSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Back" }).click();
  await page.locator(".app-shell").waitFor({ state: "visible" });
}

async function openRoutines(page: Page): Promise<void> {
  await page.locator(".sidebar-tools").getByRole("button", { name: "Routines" }).click();
  await page.locator(".routines-screen").waitFor({ state: "visible" });
  await page.waitForTimeout(600);
}

async function closeRoutines(page: Page): Promise<void> {
  await page.locator(".sidebar-session-main").first().click();
  await page.locator(".app-shell").waitFor({ state: "visible" });
}

async function openProfile(page: Page): Promise<void> {
  await page.locator(".chat-header-identity").click();
  await page.locator(".session-profile").waitFor({ state: "visible" });
  await page.waitForTimeout(1200);
}

async function closeProfile(page: Page): Promise<void> {
  await page.locator(".sidebar-session-main").first().click();
  await page.locator(".app-shell").waitFor({ state: "visible" });
}

async function setTheme(page: Page, theme: "Light" | "Dark"): Promise<void> {
  await openSettings(page);
  await page.locator(".segmented-option", { hasText: theme }).click();
  await page.waitForTimeout(450);
  await closeSettings(page);
}

test.describe("visual review", () => {
  test.skip(!enabled, "set KOU_VISUAL=1 to refresh visual captures");
  test("captures the capture editor with a fixture image", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/sample.png", import.meta.url));
    const launched = await launchApp({
      prefs: { language: "en", theme: "light" },
      bounds: { width: 1280, height: 820, x: 24, y: 24 },
      env: { KOU_E2E_CAPTURE: fixture },
    });
    try {
      await launched.app.evaluate(() => {
        const open = (globalThis as { __kouOpenCapture?: () => Promise<void> }).__kouOpenCapture;
        return open?.();
      });
      const capturePage = await waitForCapturePage(launched.app);
      await capturePage.locator(".capture-app").waitFor({ state: "visible" });
      await settle(capturePage);
      await capture(capturePage, "visual-capture-select-light-1280");
      const surface = await capturePage.locator(".capture-select-surface").boundingBox();
      if (surface) {
        await capturePage.mouse.move(surface.x + surface.width * 0.12, surface.y + surface.height * 0.12);
        await capturePage.mouse.down();
        await capturePage.mouse.move(
          surface.x + surface.width * 0.88,
          surface.y + surface.height * 0.88,
          { steps: 6 },
        );
        await capturePage.mouse.up();
      }
      await capturePage.locator(".capture-canvas-layer").waitFor({ state: "visible" });
      await settle(capturePage);
      await capture(capturePage, "visual-capture-editor-light-1280");
    } finally {
      await launched.close().catch(() => undefined);
    }
  });

  test("captures key screens across widths and themes", async () => {
    test.setTimeout(360_000);
    const dataDir = freshDir("kou-visual-data-");
    const userData = freshDir("kou-visual-profile-");
    const now = new Date().toISOString();
    const due = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    mkdirSync(join(dataDir, "todo"), { recursive: true });
    writeFileSync(
      join(dataDir, "todo", "items.json"),
      JSON.stringify(
        {
          next_id: 3,
          items: [
            {
              id: "t-1",
              title: "Buscar algo sobre Goku / Dragon Ball",
              content: "Confirmar en qué capítulo aparece y anotar la referencia para la respuesta.",
              due,
              createdAt: now,
              updatedAt: now,
            },
            {
              id: "t-2",
              title: "Revisar notas del proyecto",
              content: "Ordenar las ideas pendientes de la última conversación.",
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
        null,
        2,
      ),
    );
    const launched = await launchApp({
      userData,
      prefs: { language: "en", theme: "light" },
      bounds: { width: 1440, height: 900, x: 24, y: 24 },
      env: harnessEnv(harnessDir, dataDir),
    });
    const { app, page } = launched;
    try {
      // First run starts the local instance by itself and lands on the model step.
      await page
        .getByRole("button", { name: "Continue without syncing" })
        .waitFor({ state: "visible", timeout: 60_000 });
      await settle(page);
      await capture(page, "visual-onboarding-providers-light-1440");
      await page.getByRole("button", { name: "Continue without syncing" }).click();
      await page.locator("#onboarding-provider").waitFor({ state: "visible" });
      await settle(page);
      await capture(page, "visual-onboarding-manual-light-1440");
      await page.getByRole("button", { name: "Change", exact: true }).click();
      await expect(page.locator("#onboarding-model")).toBeVisible();
      await capture(page, "visual-onboarding-manual-expanded-light-1440");
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page.getByRole("button", { name: "Save and continue" }).click();
      await page.getByRole("button", { name: "Customize and test" }).waitFor({ state: "visible" });
      await settle(page);
      await capture(page, "visual-onboarding-voice-summary-light-1440");
      await page.getByRole("button", { name: "Customize and test" }).click();
      await page.locator(".onboarding-panel .voice-section").first().waitFor({ state: "visible" });
      await settle(page);
      await capture(page, "visual-onboarding-voice-light-1440");
      await page.getByRole("button", { name: "Save voice settings" }).click();
      await page.locator("#onboarding-session-name").waitFor({ state: "visible", timeout: 60_000 });
      await page.getByRole("button", { name: "Start" }).click();
      await page.locator(".app-shell").waitFor({ state: "visible", timeout: 180_000 });

      const composer = page.locator(".composer-input");
      await composer.fill("Revisemos la conversación y sus detalles.");
      await composer.press("Enter");
      await expect(page.locator(".bubble-own")).toContainText("Revisemos", { timeout: 15_000 });
      await page.waitForTimeout(5_000);

      const firstBubble = page.locator(".bubble-own").first();
      await firstBubble.hover();
      await firstBubble.locator(".bubble-reply").click();
      await expect(page.locator(".composer-reply")).toBeVisible();
      await settle(page);
      await capture(page, "visual-chat-reply-compose-light-1440");
      await composer.fill("Esto responde a tu mensaje.");
      await composer.press("Enter");
      await expect(page.locator(".bubble-own")).toHaveCount(2, { timeout: 15_000 });
      await expect(page.locator(".bubble-quote")).toContainText("Revisemos");
      await page.waitForTimeout(1_200);
      await capture(page, "visual-chat-reply-sent-light-1440");

      // Double-click enters multi-select mode with a floating action bar.
      await page.locator(".bubble-own").first().dblclick();
      await expect(page.locator(".selection-bar")).toBeVisible();
      await expect(page.locator(".chat-item.is-selected")).toHaveCount(1);
      await settle(page);
      await capture(page, "visual-chat-select-light-1440");
      await page.keyboard.press("Escape");
      await expect(page.locator(".selection-bar")).toBeHidden();

      // Tasks open in their own screen from the composer plus button.
      await page.locator(".composer-attach").click();
      await page.locator(".composer-menu .menu-item", { hasText: "Task" }).click();
      await expect(page.locator(".tasks-screen")).toBeVisible();
      await expect(page.locator(".task-row")).toHaveCount(2);
      await page.waitForTimeout(400);
      await capture(page, "visual-chat-tasks-light-1440");
      await page.keyboard.press("Escape");
      await expect(page.locator(".tasks-screen")).toBeHidden();

      // Tasks are reachable from the sidebar, without the old three-dot menu.
      await expect(page.locator(".chat-more-wrap")).toHaveCount(0);
      await page.locator(".sidebar-tools button[aria-label='Tasks']").click();
      await expect(page.locator(".tasks-screen")).toBeVisible();
      await page.locator(".task-row", { hasText: "Buscar algo sobre Goku" }).click();
      await expect(page.locator(".tasks-screen")).toBeHidden();
      await expect(page.locator(".composer-chip-task")).toContainText(
        "Buscar algo sobre Goku",
      );
      await settle(page);
      await capture(page, "visual-chat-task-compose-light-1440");
      await composer.fill("Mira esta tarea.");
      await composer.press("Enter");
      await expect(page.locator(".bubble-own")).toHaveCount(3, { timeout: 15_000 });
      await expect(page.locator(".composer-chip-task")).toBeHidden();
      const taskBubble = page.locator(".bubble-own").nth(2);
      await expect(taskBubble.locator(".bubble-task")).toContainText(
        "Buscar algo sobre Goku",
      );
      await expect(taskBubble).toContainText("Mira esta tarea.");
      await expect(taskBubble).not.toContainText("[todo");
      await page.waitForTimeout(1_200);
      await capture(page, "visual-chat-task-sent-light-1440");
      await page.waitForTimeout(1_200);

      for (const width of [1440, 1280, 900]) {
        await resize(app, width, width === 900 ? 700 : 900);
        await settle(page);
        await capture(page, `visual-chat-light-${width}`);
      }

      await resize(app, 1440, 900);
      await openSettings(page);
      await capture(page, "visual-settings-light-1440");
      await page.locator(".settings-nav-item", { hasText: "This computer" }).click();
      await expect(page.locator(".server-state")).toHaveText("Running", { timeout: 30_000 });
      for (const [label, name] of [
        ["Appearance", "appearance"],
        ["Desktop", "desktop"],
        ["Models", "agent"],
        ["Voice", "voice"],
        ["Remote", "remote"],
        ["This computer", "server"],
      ] as const) {
        await page.locator(".settings-nav-item", { hasText: label }).click();
        await page.waitForTimeout(450);
        await capture(page, `visual-settings-${name}-light-1440`);
      }
      await resize(app, 900, 700);
      await settle(page);
      await capture(page, "visual-settings-light-900");
      await resize(app, 1440, 900);
      await closeSettings(page);

      await openRoutines(page);
      await settle(page);
      await capture(page, "visual-routines-light-1440");
      await closeRoutines(page);

      await openProfile(page);
      await settle(page);
      await capture(page, "visual-profile-light-1440");
      await closeProfile(page);

      await setTheme(page, "Dark");
      for (const width of [1440, 900]) {
        await resize(app, width, width === 900 ? 700 : 900);
        await settle(page);
        await capture(page, `visual-chat-dark-${width}`);
      }
      await resize(app, 1440, 900);
      await openSettings(page);
      await capture(page, "visual-settings-dark-1440");
      await closeSettings(page);
      await openRoutines(page);
      await settle(page);
      await capture(page, "visual-routines-dark-1440");
      await closeRoutines(page);

      // 600 wide: window min width is 760, so emulate the viewport at the end.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 600,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.waitForTimeout(500);
      await settle(page);
      await capture(page, "visual-chat-dark-600");
      await page.locator(".sidebar-toggle").click();
      await page.waitForTimeout(500);
      await capture(page, "visual-drawer-dark-600");
      await page.locator(".sidebar-scrim").click({ position: { x: 520, y: 400 } });
      await page.waitForTimeout(450);
      await page.locator(".sidebar-toggle").click();
      await page.waitForTimeout(500);
      await openSettings(page);
      await capture(page, "visual-settings-dark-600");
    } finally {
      await launched.close().catch(() => undefined);
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(userData, { recursive: true, force: true });
    }
  });
});
