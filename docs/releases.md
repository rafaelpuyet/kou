# Releases and updates

A release is one product version shared by the Windows desktop app, the Linux server and the
Docker image. Android updates through its own repository and Play Store release.

## Publishing a release

1. Choose the version and bump it in `package.json` and `desktop/package.json` (they must match
   the release tag). The root `package.json` is the product version. Versioning is semantic and
   follows the type of change: fixes bump patch, features bump minor, and large or breaking
   changes bump major. The first public release is `0.1.0`; confirm the exact version before
   pushing.
2. If the change touches persisted data (SQLite schema, JSON files, folder layout, stored paths
   or config keys), include its automatic, idempotent migration with backup and rollback in the
   same change. Never edit a published migration. When the schema changed, add
   `src/testing/fixtures/release-<version>.sql` with the new shape and synthetic rows, so later
   releases prove they can upgrade it.
3. If the change breaks the client protocol, raise `MIN_ANDROID_VERSION_CODE` in
   `src/update/compat.ts`.
4. Commit and push `main` with all checks green.
5. Create an annotated tag matching the version and push it:
   ```bash
   git tag -a v0.1.0 -m "Release notes for 0.1.0"
   git push origin v0.1.0
   ```
6. The `Release` workflow verifies the version, runs the checks and publishes to GitHub Releases:
   - `Kou-Setup-<version>.exe` (Perseus-branded one-click Windows installer) and
     `Kou-<version>-windows-x64-update.zip` (in-app desktop payload);
   - `kou-server-<version>.tar.gz` (Linux and Docker self-update package);
   - `kou-local-runtime-<version>-windows-x64.tar.gz` (on-demand runtime for local ONNX models
     and local voice/VAD on Windows);
   - the Docker image `ghcr.io/<owner>/kou:<version>` and `:latest`;
   - `kou-update.json`, the signed update manifest read by the apps.

The release must be a normal GitHub release, not a draft or prerelease: clients read the signed
manifest from `https://updates.kouagent.dev/latest/download/kou-update.json`, which mirrors the
latest GitHub release. Self-hosted installations can point elsewhere with `KOU_UPDATE_URL`.

## Client compatibility

A breaking protocol change raises `MIN_ANDROID_VERSION_CODE` in `src/update/compat.ts` and the
matching Android `versionCode` in the app repository. Older Android builds read
`minAndroidVersionCode` in `/health` and block themselves with an update prompt.

## Signing the update manifest

`kou-update.json` is signed with Ed25519 by `scripts/release-manifest.mjs`. The workflow passes
the base64 PKCS#8 Ed25519 private key from the GitHub Actions secret
`KOU_UPDATE_SIGNING_KEY`; the manifest carries the resulting `signature` field and the clients
verify it before downloading any package. Before publishing the image or release, the workflow
requires a signed manifest accepted by both the server and desktop verifiers.

- The private key lives only in the GitHub secret (keep an offline backup; GitHub never shows a
  secret again after it is saved). Never commit it, print it or put it in a config file.
- The matching raw Ed25519 public key is embedded in two files and both must stay equal:
  - `src/update/signature.ts` (`UPDATE_PUBLIC_KEY`)
  - `desktop/src/main/updater-manifest.ts` (`UPDATE_PUBLIC_KEY`)
- To rotate the key, generate a new Ed25519 pair, replace the public key in both files, save the
  private key as `KOU_UPDATE_SIGNING_KEY` in the repository secrets and ship the new public key
  in a release. Clients only accept manifests signed by the key they embed.
- Packages are also checked by SHA-256 and size from the manifest before they are applied.
- Verify the secret is configured without reading its value:
  ```bash
  gh secret list -R rafaelpuyet/kou
  ```

## On-demand local model runtime

The Windows installer ships only Electron, the desktop bundle and the core server. Local model
packages (ONNX Runtime, `@huggingface/transformers`, sharp and VAD) are not inside
`Kou-Setup-<version>.exe`. The first time a local embedding, reranker or local voice model is
prepared, the server fetches the signed `kou-update.json`, verifies its signature, downloads and
verifies `kou-local-runtime-<version>-windows-x64.tar.gz` (SHA-256 and size) and extracts it
under `<DATA_DIR>/runtime/`. The packaged server also carries `runtime-packages.json` (each
runtime package's npm URL and integrity from the lockfile); when the release feed is unavailable
or has no runtime asset, the server installs the same packages from the public npm registry,
verifying every tarball's integrity, under `<DATA_DIR>/runtime/`. Models themselves are then
downloaded to `<DATA_DIR>/models`, and the local Phonon voice downloads its pinned native `ptts`
runtime, language model and voices to `<DATA_DIR>/voice/phonon`. Local runtime downloads are
reused across releases by content hash (the asset SHA-256 or the package manifest hash), so an
app update does not fetch them again unless the runtime changes.
Linux bare-metal and Docker keep the
runtime in their installed dependencies and need no extra download; if a downloaded runtime is
missing or fails verification, the local model lane reports the error and external providers keep
working.

## How installed apps update

- **Windows desktop**: checks the manifest at startup and every 15 minutes, downloads the update
  payload in the background, swaps `resources/app` and `resources/server` with `.prev` backups,
  replaces the running main code and reloads the window without closing or relaunching the app,
  and rolls back if the new main code or the new server does not start (see *What a desktop update
  replaces*). User data stays in `%LOCALAPPDATA%\kou\server`
  and `%APPDATA%\Kou`. The first install or a manual reinstall uses `Kou-Setup-<version>.exe`:
  it shows the custom Perseus splash (dark card, logo, version, animated progress bar) instead
  of the stock NSIS pages while the installer extracts the payload with the bundled
  multi-threaded `7za.exe` in a few seconds. The splash closes when the installer exits after
  opening Kou; silent runs (`/S`) skip the splash. The installer runs as the current user and
  keeps existing `instances.json`/`data/`, so a person who already configured an instance opens
  it directly (onboarding appears only when no instance exists).
- **Linux (bare metal)**: the supervisor (`scripts/serve.mjs`, also used by `npm run start` and
  the systemd unit) swaps the server folder with `.update-backup` and restarts it; failures roll
  back. Changes to dependencies (`package-lock.json`) or the Node floor are refused for manual
  update.
- **Docker**: with the `kou-code` volume mounted at `/app/code`, the server installs the release
  in the volume and the supervisor restarts on it without rebuilding the image. A newer image takes
  over from an older release left in the volume. Dependency or
  runtime changes require a new image (`docker compose pull` or `docker compose up -d --build`).
  Persistent `./data`, `./skills` and `kou.config.json` are kept.
- **Android**: the app updates through Play Store. Its update button asks the connected server
  to apply the server update; incompatible protocol changes raise `minAndroidVersionCode` so an
  older app blocks itself and asks to update.

## What a desktop update replaces

The payload holds only `app/` and `server/`. Applying it replaces, in the same process and window,
the local server, the main process runtime (`out/main/runtime.js`: IPC, tray, shortcuts, capture,
dictation and overlay windows, updater and server host), the preload script and the renderer.

The update is offered once it is downloaded, verified and extracted. While the new server starts, the
new runtime prepares a transparent view (`cover.html`) over the window; it holds a picture of the
interface during the reload and then uncovers the new one, which reopens the same view and session.
The replaced folders are deleted in the background afterwards.

Three things keep their previous version:

- **The Electron runtime** (`Kou.exe`) and the icons next to it are not in the payload. A release
  that needs a newer Electron requires its `Kou-Setup-<version>.exe`; until then main code must
  keep working on the Electron version already installed.
- **The entry** (`out/main/index.js`: app identity, single-instance lock, scheme registration, quit
  handling) is already installed but takes effect the next time the person opens Kou. A new runtime
  therefore has to work with the entry of earlier releases (`src/main/runtime-contract.ts` only
  grows).
- **The main window's creation options** (frame, sandbox, background color) also apply on the next
  start, because the existing window is kept.

## Startup and data recovery

When an update changes the database schema, the server associates the pre-migration SQLite
backup with the pending update. If startup fails before the new server commits the update,
the supervisor or desktop updater restores that snapshot with the previous code while the
server is stopped. Startup commits the update before resuming reviews, routines and client
traffic. Once work can resume, a cleanup error cannot roll back the database.

Before publishing, test a clean installation and a signed update on an installation with
existing sessions and scheduled jobs. Verify that the upgraded server starts without a
client, that a second startup leaves the same history, and that an interrupted update
restores the previous version and its data.

## Check frequency and cache

The server and desktop app cache the last valid manifest for 15 minutes to avoid fetching it on
every screen open. A manual check (Settings → Check for updates in desktop, or the refresh action
in Android) forces an immediate request (`status(true)` / `GET /update?refresh=1`). The desktop
app also checks at startup and every 15 minutes. A newly published release is visible after
GitHub serves the new release asset and the next check runs.
