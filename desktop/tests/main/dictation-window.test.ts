import { beforeEach, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ height: 0 }));

vi.mock("electron", () => ({
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
  BrowserWindow: class {
    webContents = { id: 1, send() {}, setWindowOpenHandler() {}, on() {}, getURL: () => "" };
    isDestroyed = () => false;
    isVisible = () => true;
    setBounds(bounds: { height: number }) { electron.height = bounds.height; }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setFocusable() {}
    loadFile() {}
    on() {}
  },
}));

import { DICTATION_HEIGHT } from "../../src/main/dictation";
import { createDictationWindow } from "../../src/main/dictation-window";

beforeEach(() => {
  vi.useFakeTimers();
});

it("keeps the live text whole when the shortcut stops the recording", async () => {
  const dictation = createDictationWindow({ isDev: false, rendererFile: "index.html", preloadPath: "preload.js" });
  dictation.toggle();
  dictation.ready();
  await dictation.report("recording");
  dictation.resize(150);
  vi.advanceTimersByTime(1000);
  dictation.toggle();
  await dictation.report("transcribing");
  expect(electron.height).toBe(150);
  await dictation.report("sending");
  expect(electron.height).toBe(DICTATION_HEIGHT);
  vi.useRealTimers();
});
