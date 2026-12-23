import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./helpers";

type Action = "minimize" | "hide" | "unmaximize";

test("a maximized window comes back maximized after being minimized, hidden or closed", async () => {
  test.skip(process.platform !== "win32", "the desktop app ships for Windows");
  const userData = mkdtempSync(join(tmpdir(), "kou-window-"));
  const act = ({ app }: LaunchedApp, action: Action) =>
    app.evaluate(({ BrowserWindow }, name) => BrowserWindow.getAllWindows()[0]?.[name](), action);
  const reopen = ({ app }: LaunchedApp) => app.evaluate(({ app: electron }) => void electron.emit("activate"));
  const expectMaximized = ({ app }: LaunchedApp, value: boolean) =>
    expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          return win?.isVisible() ? win.isMaximized() : null;
        }),
      )
      .toBe(value);
  const bounds = { width: 1000, height: 700, maximized: true };
  let launched: LaunchedApp | undefined;
  try {
    launched = await launchApp({ userData, bounds });
    await expectMaximized(launched, true);
    await act(launched, "minimize");
    await launched.page.waitForTimeout(600);
    await act(launched, "hide");
    await reopen(launched);
    await expectMaximized(launched, true);
    await act(launched, "minimize");
    await launched.page.waitForTimeout(600);
    await launched.close();

    launched = await launchApp({ userData });
    await expectMaximized(launched, true);
    await act(launched, "unmaximize");
    await expectMaximized(launched, false);
    await launched.close();

    launched = await launchApp({ userData });
    await expectMaximized(launched, false);
  } finally {
    await launched?.close();
    rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
