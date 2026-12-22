import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { capture, launchApp, settle, waitForCapturePage } from "./helpers";
import {
  createHarnessDir,
  finishProvidersStep,
  freshDir,
  harnessEnv,
  removeHarnessDir,
  waitForHealth,
  waitForPairCode,
} from "./harness";
import { assertLocalPortFree } from "./packaged-helpers";

let harnessDir = "";

test.beforeAll(async () => {
  await assertLocalPortFree();
  harnessDir = createHarnessDir();
});

test.afterAll(() => {
  removeHarnessDir(harnessDir);
});

test.describe("real harness", () => {
  test("local onboarding starts the harness, pairs and reaches chat", async () => {
    test.setTimeout(300_000);
    const dataDir = freshDir("kou-e2e-data-");
    const userData = freshDir("kou-e2e-profile-");
    const launched = await launchApp({
      userData,
      prefs: { language: "en", theme: "light" },
      bounds: { width: 1440, height: 900, x: 24, y: 24 },
      env: harnessEnv(harnessDir, dataDir),
    });
    const { page } = launched;
    let closed = false;
    try {
      // First run installs and enables the local instance without asking where kou lives.
      await page
        .getByRole("button", { name: "Continue without syncing" })
        .waitFor({ state: "visible", timeout: 60_000 });
      await settle(page);
      await capture(page, "onboarding-providers");
      await finishProvidersStep(page);

      await page.locator(".app-shell").waitFor({ state: "visible", timeout: 180_000 });
      await expect(page.locator(".sidebar-row")).toHaveCount(1);
      await expect(page.locator(".sidebar-row-name")).not.toBeEmpty();
      await settle(page);
      await capture(page, "chat-real-empty");

      const composer = page.locator(".composer-input");
      await composer.fill("hola desde e2e");
      await composer.press("Enter");
      await expect(page.locator(".bubble-own")).toContainText("hola desde e2e", {
        timeout: 15_000,
      });
      await page.waitForTimeout(6_000);
      await settle(page);
      await composer.hover();
      const own = page.locator(".bubble-own").last();
      const actions = own.locator(".bubble-actions");
      await own.hover();
      await page.waitForTimeout(160);
      expect(await actions.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
      await expect(actions).toHaveCSS("opacity", "1");
      await actions.locator(".bubble-copy").hover();
      await expect(actions).toHaveCSS("opacity", "1");
      await composer.hover();
      await expect(actions).toHaveCSS("opacity", "0");
      await capture(page, "chat-real-sent");

      const health = await fetch("http://127.0.0.1:8788/health");
      expect(health.ok).toBe(true);

      // Local server status stays visible without exposing shutdown actions.
      await page.getByRole("button", { name: "Settings" }).click();
      await page.locator(".settings-screen").waitFor({ state: "visible" });
      await page.locator(".settings-nav-item", { hasText: "This computer" }).click();
      await expect(page.locator("#settings-server .settings-updates")).toContainText("Kou updates");
      await expect(page.locator("#settings-server .settings-updates")).toContainText("Version");
      await expect(page.locator("#settings-server [role=switch]")).toHaveCount(0);
      await expect(page.locator(".server-state")).toHaveText("Running", { timeout: 30_000 });
      await page.locator(".settings-nav-item", { hasText: "Desktop" }).click();
      await expect(page.locator("#settings-desktop .settings-updates")).toHaveCount(0);

      await page.locator(".settings-nav-item", { hasText: "Models & profiles" }).click();
      const manage = page.getByRole("button", { name: "Change or add" });
      await manage.click();
      const providers = page.getByRole("dialog", { name: "Providers" });
      await expect(providers.locator('[aria-current="true"]')).toHaveCount(1);
      await expect(providers.locator(".provider-saved .provider-logo").first()).toHaveCSS("width", "24px");
      await settle(page);
      await capture(page, "saved-providers");
      await providers.getByText("Set up a provider manually").click();
      await providers.getByText("OpenAI compatible", { exact: true }).click();
      await providers.locator("#onboarding-provider-name").fill("Local test");
      await providers.locator("#onboarding-base-url").fill("http://127.0.0.1:12345/v1");
      await expect(providers.locator("#onboarding-model")).toBeHidden();
      await capture(page, "provider-manual");
      await providers.getByText("Save and use").click();
      await expect(providers).toBeHidden({ timeout: 60000 });
      await manage.click();
      await expect(providers.locator('[aria-current="true"]')).toContainText("Local test");
      await expect(providers.locator('[aria-current="true"]')).toContainText("127.0.0.1:12345");
      await settle(page);
      await capture(page, "switch-provider");
      await providers.getByRole("button", { name: /oc-go.*Use/ }).click();
      await expect(providers).toBeHidden({ timeout: 60000 });
      await manage.click();
      await expect(providers.locator('[aria-current="true"]')).toContainText("oc-go");
      await page.keyboard.press("Escape");
      await expect(providers).toBeHidden();

      // Selecting OpenAI-compatible focuses the API key field without scrolling the document and blanking the app.
      await page.locator(".settings-nav-item", { hasText: "Voice" }).click();
      await page.locator('input[name="settings-stt-provider"][value="openai"]').check({ force: true });
      const screenTop = await page.locator(".settings-screen").evaluate((el) => el.getBoundingClientRect().top);
      await page.locator("#settings-stt-key").focus();
      await page.waitForTimeout(300);
      const scroll = await page.evaluate(() => {
        const root = document.querySelector("#root");
        const screen = document.querySelector(".settings-screen");
        return {
          rootTop: root?.getBoundingClientRect().top ?? -1,
          rootScrollTop: root?.scrollTop ?? -1,
          screenTop: screen?.getBoundingClientRect().top ?? -1,
          docScrollTop: document.documentElement.scrollTop,
          bodyScrollTop: document.body.scrollTop,
        };
      });
      expect(scroll).toEqual({
        rootTop: 0,
        rootScrollTop: 0,
        screenTop,
        docScrollTop: 0,
        bodyScrollTop: 0,
      });
      await expect(page.locator("#settings-stt-key")).toBeFocused();
      await expect(page.locator(".settings-screen")).toBeVisible();
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.getByRole("button", { name: "Keep editing" }).click();
      await expect(page.locator("#settings-stt-key")).toBeVisible();

      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.getByRole("button", { name: "Discard changes and leave" }).click();
      await page.locator(".app-shell").waitFor({ state: "visible" });

      await launched.close();
      closed = true;

      // Relaunch with the same profile: onboarding is skipped and the instance is still listed.
      const again = await launchApp({
        userData,
        bounds: { width: 1440, height: 900, x: 24, y: 24 },
        env: harnessEnv(harnessDir, dataDir),
      });
      try {
        await again.page.locator(".app-shell").waitFor({ state: "visible", timeout: 30_000 });
        await expect(again.page.locator(".sidebar-row")).toHaveCount(1);
        await expect(again.page.locator(".onboarding-screen")).toHaveCount(0);
        await settle(again.page);
        await capture(again.page, "chat-real-relaunch");
      } finally {
        await again.close();
      }
    } finally {
      if (!closed) await launched.close().catch(() => undefined);
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(userData, { recursive: true, force: true });
    }
  });

  test("capture editor sends image and text as one message to a non-active session", async () => {
    test.setTimeout(300_000);
    const fixture = fileURLToPath(new URL("./fixtures/sample.png", import.meta.url));
    const dataDir = freshDir("kou-e2e-capture-data-");
    const userData = freshDir("kou-e2e-capture-profile-");
    const launched = await launchApp({
      userData,
      prefs: { language: "en", theme: "light" },
      bounds: { width: 1440, height: 900, x: 24, y: 24 },
      env: { ...harnessEnv(harnessDir, dataDir), KOU_E2E_CAPTURE: fixture },
    });
    const { page } = launched;
    try {
      await page
        .getByRole("button", { name: "Continue without syncing" })
        .waitFor({ state: "visible", timeout: 60_000 });
      await settle(page);
      await finishProvidersStep(page);
      await page.locator(".app-shell").waitFor({ state: "visible", timeout: 180_000 });
      await expect(page.locator(".sidebar-session")).toHaveCount(1);

      const defaultName = (await page.locator(".sidebar-session-name").first().innerText()).trim();
      await page.locator(".sidebar-session-add").click();
      await page.locator("#session-dialog-name").fill("Segunda");
      await page.getByRole("button", { name: "Create" }).click();
      await expect(page.locator(".sidebar-session")).toHaveCount(2, { timeout: 15_000 });
      await expect(page.locator(".sidebar-session.is-active .sidebar-session-name")).toHaveText(
        "Segunda",
      );

      await launched.app.evaluate(() => {
        const open = (globalThis as { __kouOpenCapture?: () => Promise<void> }).__kouOpenCapture;
        return open?.();
      });
      const capturePage = await waitForCapturePage(launched.app);
      await capturePage.locator(".capture-app").waitFor({ state: "visible" });
      // First drag over the screen to pick the region, then the annotation layer appears.
      const surface = await capturePage.locator(".capture-select-surface").boundingBox();
      expect(surface).not.toBeNull();
      if (surface) {
        await capturePage.mouse.move(surface.x + surface.width * 0.1, surface.y + surface.height * 0.1);
        await capturePage.mouse.down();
        await capturePage.mouse.move(
          surface.x + surface.width * 0.9,
          surface.y + surface.height * 0.9,
          { steps: 6 },
        );
        await capturePage.mouse.up();
      }
      await capturePage.locator(".capture-canvas-layer").waitFor({ state: "visible" });
      await capturePage.locator("#capture-target option").first().waitFor({ state: "attached" });
      const options = await capturePage.locator("#capture-target option").all();
      let targetValue = "";
      for (const option of options) {
        if ((await option.innerText()).trim() === defaultName) {
          targetValue = (await option.getAttribute("value")) ?? "";
          break;
        }
      }
      expect(targetValue).not.toBe("");
      await capturePage.locator("#capture-target").selectOption(targetValue);

      // Draw a stroke on the fixture and add a caption.
      const box = await capturePage.locator(".capture-canvas-layer").boundingBox();
      expect(box).not.toBeNull();
      if (box) {
        await capturePage.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
        await capturePage.mouse.down();
        await capturePage.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 6 });
        await capturePage.mouse.up();
      }
      await capturePage.locator("#capture-message").fill("mira esta captura");
      await settle(capturePage);
      await capture(capturePage, "capture-editor-real");
      await capturePage.getByRole("button", { name: "Send" }).click();

      await expect(page.locator(".sidebar-session.is-active .sidebar-session-name")).toHaveText(
        defaultName,
        { timeout: 20_000 },
      );
      const bubble = page.locator(".bubble-own").last();
      await expect(bubble).toContainText("mira esta captura", { timeout: 20_000 });
      await expect(bubble.locator(".bubble-attachments")).toHaveCount(1);
      await settle(page);
      await capture(page, "capture-real-delivered");
    } finally {
      await launched.close().catch(() => undefined);
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(userData, { recursive: true, force: true });
    }
  });

  test("remote onboarding pairs with a running harness", async () => {
    test.setTimeout(180_000);
    const dataDir = freshDir("kou-e2e-remote-data-");
    const baseUrl = "http://127.0.0.1:8788";
    const child: ChildProcess = spawn(
      process.execPath,
      ["--import", "tsx", "src/index.ts"],
      {
        cwd: harnessDir,
        env: { ...process.env, DATA_DIR: dataDir, KOU_BROWSER_CHANNEL: "msedge" },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const userData = freshDir("kou-e2e-remote-profile-");
    writeFileSync(
      join(userData, "instances.json"),
      JSON.stringify(
        {
          instances: [
            {
              id: "existing",
              name: "kou",
              baseUrl: "http://127.0.0.1:9",
              mode: "local",
              createdAt: Date.now(),
            },
          ],
          activeId: "existing",
        },
        null,
        2,
      ),
    );
    const launched = await launchApp({
      userData,
      prefs: { language: "en", theme: "dark", hostEnabled: false },
      bounds: { width: 1440, height: 900, x: 24, y: 24 },
    });
    const { page } = launched;
    try {
      await waitForHealth(baseUrl, 45_000);
      const code = await waitForPairCode(dataDir, 20_000);
      await page.locator(".app-shell").waitFor({ state: "visible", timeout: 20_000 });
      await page.locator(".sidebar-add").click();
      await expect(page.locator("#onboarding-address")).toBeVisible({ timeout: 20_000 });

      await page.locator("#onboarding-address").fill(baseUrl);
      await page.locator("#onboarding-address").press("Enter");
      await expect(page.locator("#onboarding-code")).toBeFocused();
      await expect(page.locator("#onboarding-address")).toHaveValue(baseUrl);
      await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "2");
      await page.locator("#onboarding-code").fill(code);
      await settle(page);
      await capture(page, "onboarding-remote");
      await page.getByRole("button", { name: "Connect" }).click();
      await page.locator("#onboarding-session-name").waitFor({ state: "visible", timeout: 60_000 });
      await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2");
      await page.getByRole("button", { name: "Start" }).click();

      // Adding another instance pairs and returns to the chat.
      await page.locator(".app-shell").waitFor({ state: "visible", timeout: 60_000 });
      await expect(page.locator(".sidebar-row")).toHaveCount(2);
      await settle(page);
      await capture(page, "chat-remote-dark");
      expect(existsSync(join(dataDir, "kou.db"))).toBe(true);
    } catch (error) {
      console.error("harness output:\n", output);
      throw error;
    } finally {
      await launched.close().catch(() => undefined);
      rmSync(userData, { recursive: true, force: true });
      if (child.exitCode === null) child.kill();
      await new Promise<void>((done) => {
        if (child.exitCode !== null) return done();
        const timer = setTimeout(done, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
      });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
