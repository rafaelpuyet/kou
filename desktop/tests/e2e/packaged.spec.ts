import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { _electron as electron } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { capture, settle } from "./helpers";
import {
  assertLocalPortFree,
  desktopShortcut,
  enabled,
  findKouUninstall,
  finishProvidersStep,
  installKey,
  installedProcessCount,
  installerPath,
  killInstalled,
  realLocalAppData,
  regDeleteKey,
  regDeleteRun,
  regKeyExists,
  regQueryValue,
  regSetRun,
  regSetValue,
  runInstaller,
  runUninstaller,
  RUN_KEY,
  startMenuShortcut,
  version,
  waitFor,
} from "./packaged-helpers";

test.describe("packaged Windows build", () => {
  test.skip(!enabled, "set KOU_PACKAGED_E2E=1 after npm run dist:win");
  test("Kou-Setup.exe installs, packaged app runs, reinstalling keeps data and uninstalling removes the app", async () => {
    test.setTimeout(420_000);
    expect(existsSync(installerPath), `installer not found: ${installerPath}`).toBe(true);
    await assertLocalPortFree();
    const registered = findKouUninstall();
    if (registered !== null) {
      throw new Error(`Kou is already installed (${registered}); uninstall it before running this test.`);
    }

    const originalRun = regQueryValue(RUN_KEY, "Kou");
    const sandbox = mkdtempSync(join(tmpdir(), "kou-packaged-e2e-"));
    const localAppData = join(sandbox, "LocalAppData");
    const roaming = join(sandbox, "Roaming");
    const profileDir = join(sandbox, "profile");
    const installDir = join(sandbox, "Kou App");
    const backupDir = join(sandbox, "backup");
    mkdirSync(localAppData, { recursive: true });
    mkdirSync(join(roaming, "Microsoft", "Windows", "Start Menu", "Programs"), { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(profileDir, "prefs.json"), JSON.stringify({ language: "en", theme: "light" }, null, 2));
    writeFileSync(
      join(profileDir, "window-state.json"),
      JSON.stringify({ width: 1440, height: 900, x: 24, y: 24, maximized: false }),
    );

    const shortcutBackups = [startMenuShortcut, desktopShortcut].map((path) => {
      if (!existsSync(path)) return { path, backup: null };
      const backup = join(backupDir, basename(path));
      copyFileSync(path, backup);
      return { path, backup };
    });

    const kouExe = join(installDir, "Kou.exe");
    const serverRoot = join(localAppData, "kou", "server");
    const serverConfig = join(serverRoot, "kou.config.json");
    const serverData = join(serverRoot, "data");
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      LOCALAPPDATA: localAppData,
      APPDATA: roaming,
      KOU_USER_DATA: profileDir,
      ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
    };

    try {
      // The installer reuses the existing install folder from this key, so point it at the sandbox.
      regSetValue(installKey, "InstallLocation", installDir);

      // First install with the NSIS installer.
      expect(runInstaller(join(sandbox, "install-1.log"))).toBe(0);
      expect(existsSync(kouExe)).toBe(true);
      expect(existsSync(join(installDir, "resources", "app", "out", "main", "index.js"))).toBe(true);
      expect(existsSync(join(installDir, "resources", "server", "KouServer.exe"))).toBe(true);
      expect(existsSync(join(installDir, "resources", "server", "dist", "index.js"))).toBe(true);
      expect(
        existsSync(join(installDir, "resources", "server", "node_modules", "@kou", "protocol", "dist", "index.js")),
      ).toBe(true);
      expect(existsSync(join(installDir, "Uninstall Kou.exe"))).toBe(true);
      // Kou updates itself, so electron-builder's cached copy of the installer is removed.
      expect(existsSync(join(realLocalAppData, "kou-desktop-updater", "installer.exe"))).toBe(false);
      expect(existsSync(startMenuShortcut)).toBe(true);
      expect(existsSync(desktopShortcut)).toBe(true);
      const uninstallKey = findKouUninstall(installDir);
      expect(uninstallKey).not.toBeNull();
      expect(regQueryValue(uninstallKey ?? "", "DisplayVersion")).toBe(version);
      expect(regQueryValue(installKey, "InstallLocation")).toBe(installDir);

      // Packaged app end to end with the installed binary.
      const app = await electron.launch({
        executablePath: kouExe,
        args: [],
        env,
      });
      try {
        const page = await app.firstWindow();
        await page.waitForLoadState("domcontentloaded");
        await page.locator(".onboarding-screen").waitFor({ state: "visible", timeout: 20_000 });
        await settle(page);
        await capture(page, "packaged-onboarding");

        // The installed app registers autostart (default preference) pointing at the installed binary.
        const expectedRun = `"${kouExe}" --tray`;
        const runDeadline = Date.now() + 20_000;
        let runValue = regQueryValue(RUN_KEY, "Kou");
        while (runValue !== expectedRun && Date.now() < runDeadline) {
          await new Promise((done) => setTimeout(done, 500));
          runValue = regQueryValue(RUN_KEY, "Kou");
        }
        expect(runValue).toBe(expectedRun);

        await finishProvidersStep(page);
        await page.locator(".app-shell").waitFor({ state: "visible", timeout: 180_000 });
        await expect(page.locator(".sidebar-row")).toHaveCount(1);
        await settle(page);

        // Version is visible in Settings.
        await page.getByRole("button", { name: "Settings" }).click();
        await page.locator(".settings-screen").waitFor({ state: "visible" });
        await page.locator(".settings-nav-item", { hasText: "Server and version" }).click();
        await expect(page.getByText(`Version ${version}`)).toHaveCount(1);
        await settle(page);
        await capture(page, "packaged-settings");
        await page.getByRole("button", { name: "Back", exact: true }).click();
        await page.locator(".app-shell").waitFor({ state: "visible" });

        // Chat round trip against the bundled server.
        const composer = page.locator(".composer-input");
        await composer.fill("hola empaquetado");
        await composer.press("Enter");
        await expect(page.locator(".bubble-own")).toContainText("hola empaquetado", {
          timeout: 15_000,
        });
        await page.waitForTimeout(5_000);
        await settle(page);
        await capture(page, "packaged-chat");

        // Routines and profile screens render with the live server.
        await page.locator(".sidebar-tools").getByRole("button", { name: "Routines" }).click();
        await page.locator(".routines-screen").waitFor({ state: "visible" });
        await settle(page);
        await capture(page, "packaged-routines");
        await page.locator(".sidebar-session-main").first().click();
        await page.locator(".app-shell").waitFor({ state: "visible" });
        await page.locator(".chat-header-identity").click();
        await page.locator(".session-profile").waitFor({ state: "visible" });
        await page.waitForTimeout(1200);
        await settle(page);
        await capture(page, "packaged-profile");
        await page.locator(".sidebar-session-main").first().click();
        await page.locator(".app-shell").waitFor({ state: "visible" });

        // Local server data and config live under %LOCALAPPDATA%\kou\server.
        expect(existsSync(join(serverData, "kou.db"))).toBe(true);
        expect(existsSync(serverConfig)).toBe(true);
        expect(JSON.parse(readFileSync(serverConfig, "utf8"))).toEqual({
          gateway: { channels: ["push"], push: { port: 8788, openTunnel: false } },
        });

        // Close to tray keeps the app alive and hides the window.
        await app.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows()[0]?.close();
        });
        await new Promise((done) => setTimeout(done, 800));
        const visibility = await app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          return win ? win.isVisible() : null;
        });
        expect(visibility).toBe(false);
        const stillAlive = await app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          return Boolean(win && !win.isDestroyed());
        });
        expect(stillAlive).toBe(true);

        // A second launch while running focuses the first window instead of opening another.
        const second = spawnSync(kouExe, [], { env, timeout: 15_000 });
        expect(second.status === null ? -1 : second.status).not.toBe(-1);
        await app.evaluate(({ BrowserWindow }) => {
          const wins = BrowserWindow.getAllWindows();
          wins[0]?.show();
          return wins.length;
        });
        const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
        expect(windowCount).toBe(1);
      } finally {
        await app.close().catch(() => undefined);
      }

      // Quitting must not leave the bundled server running.
      const stopDeadline = Date.now() + 15_000;
      while (installedProcessCount(installDir, "KouServer.exe") > 0 && Date.now() < stopDeadline) {
        await new Promise((done) => setTimeout(done, 500));
      }
      expect(installedProcessCount(installDir, "KouServer.exe")).toBe(0);
      killInstalled(installDir);

      // Reinstalling over an existing install preserves data and configuration.
      const marker = join(serverData, "marker.txt");
      writeFileSync(marker, "keep me");
      const customConfig = JSON.stringify(
        { gateway: { channels: ["console"], push: { port: 8788 } } },
        null,
        2,
      );
      writeFileSync(serverConfig, customConfig);

      expect(runInstaller(join(sandbox, "install-2.log"))).toBe(0);
      expect(readFileSync(marker, "utf8")).toBe("keep me");
      expect(readFileSync(serverConfig, "utf8")).toBe(customConfig);
      expect(existsSync(kouExe)).toBe(true);
      expect(existsSync(join(installDir, "resources", "server", "KouServer.exe"))).toBe(true);
      expect(existsSync(startMenuShortcut)).toBe(true);
      expect(findKouUninstall(installDir)).not.toBeNull();

      // Uninstalling removes the program, shortcuts and registry entries but keeps user data.
      killInstalled(installDir);
      runUninstaller(installDir);
      await waitFor(
        () => !existsSync(installDir) && !regKeyExists(installKey) && findKouUninstall(installDir) === null,
        60_000,
        "the uninstaller did not finish",
      );
      expect(existsSync(kouExe)).toBe(false);
      expect(existsSync(startMenuShortcut)).toBe(false);
      expect(existsSync(desktopShortcut)).toBe(false);
      expect(readFileSync(marker, "utf8")).toBe("keep me");
      expect(readFileSync(serverConfig, "utf8")).toBe(customConfig);
    } finally {
      killInstalled(installDir);
      try {
        if (existsSync(kouExe)) {
          runUninstaller(installDir);
          await waitFor(
            () => !existsSync(installDir) && !regKeyExists(installKey),
            30_000,
            "cleanup uninstall did not finish",
          );
        }
      } catch {
        // Forced cleanup below.
      }
      killInstalled(installDir);
      if (existsSync(installDir)) {
        rmSync(installDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      }
      if (regKeyExists(installKey)) regDeleteKey(installKey);
      const leftoverUninstall = findKouUninstall(installDir);
      if (leftoverUninstall !== null) regDeleteKey(leftoverUninstall);
      for (const { path, backup } of shortcutBackups) {
        if (backup !== null) {
          mkdirSync(dirname(path), { recursive: true });
          copyFileSync(backup, path);
        } else {
          rmSync(path, { force: true });
        }
      }
      if (originalRun === null) regDeleteRun("Kou");
      else regSetRun("Kou", originalRun);
      await new Promise((done) => setTimeout(done, 500));
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  });
});
