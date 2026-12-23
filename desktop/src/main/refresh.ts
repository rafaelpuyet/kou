import { WebContentsView, type BrowserWindow, type WebContents } from "electron";
import type { UpdateScene } from "../shared/update";

const STEP_MS = 2_000;
const LOAD_MS = 4_000;
/** An instance that does not answer must not hold the new interface back. */
const CONTENT_MS = 1_500;

const READ_SCENE = `(() => {
  const storm = document.querySelector(".update-storm");
  const root = document.documentElement;
  return {
    x: storm ? Number(storm.dataset.x ?? innerWidth / 2) : null,
    y: storm ? Number(storm.dataset.y ?? innerHeight / 2) : null,
    accent: getComputedStyle(root).getPropertyValue("--accent").trim(),
    dark: root.dataset.theme === "dark",
  };
})()`;

// Timers, not frames: a window behind others stops producing frames.
const WAIT_CONTENT = `new Promise((done) => {
  const limit = Date.now() + ${CONTENT_MS};
  const look = () => {
    const shown = document.querySelector(".app-shell, .settings-screen, .onboarding-screen");
    if ((shown && !document.querySelector('.chat-loading, .sidebar-empty[aria-busy="true"]')) || Date.now() > limit) {
      document.fonts.ready.then(() => setTimeout(done, 60));
    }
    else setTimeout(look, 30);
  };
  look();
})`;

async function within<T>(work: Promise<T>, ms = STEP_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The window took too long to answer.")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function reload(contents: WebContents): Promise<void> {
  const loaded = new Promise<void>((done) => contents.once("did-finish-load", () => done()));
  contents.reload();
  await within(loaded, LOAD_MS);
  await within(contents.executeJavaScript(WAIT_CONTENT), CONTENT_MS + STEP_MS);
}

export interface WindowRefresh {
  /** Reloads the window under a picture of itself, so the new interface appears without a blank gap. */
  run: () => Promise<void>;
  dispose: () => void;
}

/** Loads the page that covers the reload ahead of time, while the updated server starts. */
export function prepareRefresh(win: BrowserWindow, coverFile: string): WindowRefresh {
  const contents = win.webContents;
  const cover = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } });
  cover.setBackgroundColor("#00000000");
  const loaded = cover.webContents.loadFile(coverFile);
  loaded.catch(() => undefined);
  const resize = () => {
    const [width = 0, height = 0] = win.getContentSize();
    cover.setBounds({ x: 0, y: 0, width, height });
  };
  const drive = (code: string) => within(cover.webContents.executeJavaScript(code));
  const dispose = () => {
    if (!win.isDestroyed()) {
      win.removeListener("resize", resize);
      win.contentView.removeChildView(cover);
    }
    if (!cover.webContents.isDestroyed()) cover.webContents.close();
  };

  return {
    dispose,
    run: async () => {
      let reloaded = false;
      try {
        if (!win.isVisible() || win.isMinimized()) return;
        const scene = (await within(contents.executeJavaScript(READ_SCENE))) as UpdateScene;
        await within(loaded);
        resize();
        win.on("resize", resize);
        win.contentView.addChildView(cover);
        await drive(`window.kouCover.start(${JSON.stringify(scene)})`);
        await contents.insertCSS(".update-storm { display: none !important }");
        const picture = await within(contents.capturePage());
        await drive(`window.kouCover.hold("data:image/jpeg;base64,${picture.toJPEG(94).toString("base64")}")`);
        reloaded = true;
        await reload(contents);
        await drive("window.kouCover.reveal()");
      } catch (error) {
        console.error("[update] the window was refreshed without its transition:", error);
      } finally {
        if (!reloaded && !win.isDestroyed()) contents.reload();
        dispose();
      }
    },
  };
}
