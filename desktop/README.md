# kou desktop

Electron + React + TypeScript app for Windows. It talks to the kou harness over HTTP/WS, either
running it locally as a sidecar or connecting to a remote instance with an address and pairing
code. Code and comments are in English; the UI ships in English and Spanish (`System`, `English`,
`Español` in Settings → Appearance → Language).

## First run from the repository root

```sh
npm ci
npm run build -w @kou/protocol
cd desktop
npm ci
npm run dev
```

The desktop app can start the local server for you.

## Commands

Run from `desktop/`:

| Command | What it does |
| --- | --- |
| `npm run dev` | Electron with hot reload for the renderer |
| `npm run build` | Builds main, preload and renderer into `out/` |
| `npm run start` | Previews the production build |
| `npm run typecheck` | Type checks main/preload/tests and renderer |
| `npm run lint` | Biome lint over `src` and `tests` |
| `npm test` | Vitest unit tests (`tests/renderer`) |
| `npm run test:e2e` | Playwright end-to-end tests with Electron (run `npm run build` first) |
| `npm run dist:win` | Builds `Kou-Setup-<version>.exe` and `Kou-<version>-windows-x64-update.zip` outside the repo (parent folder) |

`@kou/protocol` is consumed from `../packages/protocol`; run `npm run build -w @kou/protocol`
in the repo root after changing the contract.

## Local harness in development

The main process looks for the server in this order: `KOU_SERVER_DIR`, `<exe dir>/server`,
`<resources>/server` (packaged), `desktop/server`, then the repo root (`..`). In development it
spawns the repo harness with `node --import tsx src/index.ts` from `cwd = kou/`. Point it
elsewhere with:

- `KOU_SERVER_DIR`: directory containing `dist/index.js` or `src/index.ts`.
- `KOU_NODE`: runtime executable (`node.exe` / `KouServer.exe`).
- `KOU_DESKTOP_DATA_DIR`: overrides the harness data directory (`DATA_DIR`).
- `KOU_USER_DATA`: overrides Electron `userData` (used by tests).
- `KOU_PREVIEW`: URL hash for visual previews (e.g. `shell` renders the empty shell).

When packaged, the harness runs from `resources/server` with `cwd = %LOCALAPPDATA%\kou\server`,
so `kou.config.json` and `data/` stay in the same place as in earlier Windows installs.

## Windows shell

- **Window bar**: the window has no system frame; `TitleBar.tsx` draws a slim bar in the app's
  own style (Perseus mark, wordmark, drag region and minimize / maximize-restore / close buttons).
  The main process reports maximize state with `window:isMaximized` and the `window-state` event.
- **App icon**: the Perseus silhouette alone, with no tile or background; the window, taskbar,
  shortcuts, tray, installed exe and installer all use it.
- **Installer window**: interactive runs of `Kou-Setup-<version>.exe` show only
  `desktop/scripts/installer-splash.cs` (compiled during packaging with .NET Framework
  `csc.exe`): a dark Perseus card with the version and an animated orange progress bar, in
  Spanish or English by system UI language. Packaging patches electron-builder's NSIS install
  section template to hide the stock window, stop a running Kou/KouServer silently, embed and
  launch the splash, and let it close when the installer exits after opening Kou. Silent runs
  (`/S`) skip the splash. The installer extracts with the bundled multi-threaded `7za.exe` instead of
  electron-builder's single-threaded NSIS plugin, so installing takes seconds rather than about
  a minute.
- **Tray**: Open Kou / Server (opens Settings → This computer) / Quit. The icon lives at
  `resources/tray.ico` when packaged and `desktop/resources/tray.ico` in development. The taskbar
  icon shows a red circle badge with the numeric count (`unread-*.ico`, `unread-many.ico` above
  9) of unread notifications or pending actions, whichever is greater, never an exclamation
  icon; the badge fills most of the 16 px overlay without covering it completely so the number
  stays readable; `working` only drives the indeterminate progress bar, and the tray tooltip says
  «Requiere tu atención» / «Action needed».
- **Close to tray** (default on): closing the window hides it and keeps the app and local server
  running. Disable in Settings → Notifications to make closing quit.
- **Autostart** (default on, packaged only): registers the `Kou` value under
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` with `--tray`, so login starts hidden in
  the tray. Development runs never touch the registry entry.
- **Single instance**: a second launch focuses the existing window.
- **Chat confirmations** use the optional progress field `outcome` for confirmed task creation and closure and routine creation, editing, pausing, resuming and deletion. Live updates and history render the same standalone plain-text line with the title. Other operations stay in the step list.
- **Notifications**: native notifications for messages, notices, routines and calls while the
  window is hidden or unfocused; clicking one focuses the window and opens the instance.
  Action-needed events (approvals, questions, browser handoffs, call requests) also play a
  distinct three-note chime, show a native notification even when the window is focused and mark
  the sidebar with a numeric badge and the thread with the pending cards; they do not add an
  in-app alert toast or a red `!` badge.
- **Quit**: the main process waits for the owned local server to exit before quitting, so no
  orphan `KouServer.exe` is left behind.

## Remote instance (Docker/Linux)

Docker and Linux support may be unstable.

The harness exposes the gateway on its configured port (default `8788`). To connect the desktop
app to a harness running on another machine or container:

1. Make the gateway reachable (published port on the LAN, or the OpenTunnel URL shown in
   Settings → Remote; `GET/POST /tunnel` toggles it at runtime and `POST /tunnel/code` issues a
   fresh code).
2. Run `kou pair` on the server (`docker compose exec kou kou pair` in Docker) to print the
   current pairing code, URL and QR; the server also prints the code at startup.
3. In the desktop app choose **Connect to another instance**, enter the address
   (`http://host:8788` or the `https://…` tunnel URL) and the code.

For a local Docker check, publish the port and open `http://127.0.0.1:8788/health`; the remote
pairing flow is the same as a phone's.

Settings → Remote shows the server's update status (`GET /update`) and, when the instance supports
it, applies an update in place (`POST /update`), polling until the server restarts on the new
version; an instance that cannot update itself (for example after an image or dependency change)
asks to be updated on the host instead.

## Tests

- `tests/renderer/*.test.ts(x)`: Vitest unit tests (tokens + contrast, theme, i18n, screens,
  chat, calls).
- `tests/e2e/shell.spec.ts`: empty shell in light/dark at 1440 and 900, checks CSP isolation and
  design tokens.
- `tests/e2e/real.spec.ts`: boots a throwaway harness from a temp folder (reusing the repo
  `node_modules`; it needs port 8788 free), pairs through local onboarding, sends a chat message, relaunches with the
  same profile, and pairs through remote onboarding.
- `tests/e2e/update-in-place.spec.ts`: links the Electron runtime into a temp folder as a packaged
  install, applies signed updates from a local feed and checks that the new main code answers in the
  same window and process, and that a broken build goes back to the previous one.
- `tests/e2e/packaged.spec.ts`: opt-in (`KOU_PACKAGED_E2E=1`, after `npm run dist:win`) test of
  the NSIS installer: points the install registry key at a temp sandbox, runs
  `Kou-Setup-<version>.exe` silently (`/S`, bypassing the Perseus splash), checks the installed
  files, Start menu and desktop shortcuts, uninstall registry entry and autostart, runs the
  installed `Kou.exe` end to end (onboarding, chat, settings version, routines, profile,
  close-to-tray, single instance, server shutdown on quit), then reinstalls over it and checks
  that `%LOCALAPPDATA%\kou\server\data` and `kou.config.json` are preserved, and finally
  uninstalls and checks that the program, shortcuts and registry entries are gone while user
  data remains. Original shortcuts and the `Kou` Run value are restored afterwards. It refuses
  to run while another Kou installation is registered.
- `tests/e2e/visual.spec.ts`: opt-in (`KOU_VISUAL=1`) capture pass across 1440/1280/900/600 and
  light/dark for chat, settings, routines and profile. Screenshots land in
  `test-results/screenshots/`.

Example (PowerShell): `$env:KOU_PACKAGED_E2E="1"; npm run test:e2e -- tests/e2e/packaged.spec.ts`.

## Packaging

Windows packaging requires stable Rust with Cargo (edition 2024) and the MSVC C++ build tools.
The build includes the local call synthesizer in both the installer and the in-app update.
For local development, run `node scripts/build-phonon.mjs` from the repository root to enable
the same resident voice process. Without the helper, calls use per-sentence synthesis.

`npm run dist:win` (from `desktop/`) runs `../scripts/package-desktop.mjs`:

1. Builds `@kou/protocol` and the desktop bundle (`out/`).
2. Stages the harness in `desktop/build/server`: compiles it with `tsc` into `dist/` and
   installs production dependencies (`npm ci --omit=dev --ignore-scripts`, offline first)
   including the `@kou/protocol` workspace link, `providers.json` and `skills/`. Copies
   `node.exe` as `KouServer.exe`.
3. Runs `electron-builder --win nsis --x64` with `desktop/electron-builder.yml`: a per-user
   one-click NSIS installer (default folder `%LOCALAPPDATA%\Programs\kou-desktop`,
   desktop and Start menu shortcuts, `runAfterFinish`). `scripts/after-pack.cjs` copies the
   staged server into `resources/server` (dereferencing the workspace symlink, since
   `extraResources` skips `node_modules`), and `scripts/installer.nsh` removes electron-builder's
   cached copy of the installer in `%LOCALAPPDATA%\kou-desktop-updater` because Kou updates
   itself.
4. Verifies the unpacked layout (`Kou.exe`, `resources/app`, `resources/server`, tray assets)
   and writes `../Kou-<version>-windows-x64-update.zip` with only `app/` and `server/` (the
   folders the in-app updater swaps), checking that no logs or temp files are inside.
5. Compiles `desktop/scripts/installer-splash.cs` to `desktop/build/nsis/kou-splash.exe`
   with .NET Framework `csc.exe` (embedding `resources/icon.ico`), copies `7za.exe` next to
   it, and patches electron-builder's NSIS templates (`extractAppPackage.nsh` for the fast
   extractor, `installSection.nsh` to hide the stock window and launch the splash) with
   template-shape checks so an electron-builder update fails loudly.
6. Copies the installer to `../Kou-Setup-<version>.exe` (both artifacts stay outside the
   repo). The staging folder is removed afterwards (`--keep-stage` keeps it).

The installed app lives in `%LOCALAPPDATA%\Programs\kou-desktop` and keeps user data outside
that folder, so updating, reinstalling or uninstalling leaves `kou.config.json` and `data/` intact.
The app seeds a default `kou.config.json` (`push` on 8788, public tunnel off) when the file is missing.
On first launch the app also registers autostart under
`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (`Kou` → `"<install dir>\Kou.exe" --tray`).

## Updates

Updates happen inside the app, never by extracting a zip or running a script: `DesktopUpdater`
reads `kou-update.json` from GitHub Releases, downloads the `-update.zip` payload in the
background, verifies its SHA-256 and size, extracts it into `%APPDATA%\Kou\updates\<version>`,
stops the local server, swaps `resources\app` and `resources\server` with `.prev` backups, replaces
the running main code (`src/main/runtime.ts`) in the same process and window, starts the new server
and reloads the window; any failure restores the previous folders, main code and server. The app is
never relaunched. `src/main/index.ts` and the Electron runtime are not replaced in place; see
`docs/releases.md`. First installs and reinstalls use `Kou-Setup-<version>.exe`. Uninstalling keeps
`%APPDATA%\Kou` and `%LOCALAPPDATA%\kou\server`.

## Storage

- Electron data: `%APPDATA%\Kou` (`prefs.json`, `instances.json`, encrypted `secrets.json`,
  `device-key.json`, `host-config.json`, `window-state.json`).
- Installed program: `%LOCALAPPDATA%\Programs\Kou` (`Kou.exe`, `resources\app`, `resources\server`).
- Local harness program: `%LOCALAPPDATA%\Programs\Kou\resources\server`.
- Local harness config and data when packaged: `%LOCALAPPDATA%\kou\server\kou.config.json` and
  `%LOCALAPPDATA%\kou\server\data`.
