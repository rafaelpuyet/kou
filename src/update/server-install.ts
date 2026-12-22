// Self-update of the server itself: Docker code volume and bare-metal / single-folder installs.
// The release payload is downloaded, verified, extracted next to its destination and swapped
// atomically; the supervisor (`scripts/serve.mjs`) then restarts the process with the new code.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { UpdateManifest } from "@kou/protocol";
import { writeFileAtomicSync } from "../atomic.js";
import { log } from "../logger.js";
import { updateAssetUrl, type ApplyReporter } from "./service.js";
import {
  DEFAULT_RESTART_DELAY_MS,
  DOWNLOAD_TIMEOUT_MS,
  SERVER_RESTART_CODE,
  SWAPPED_ITEMS,
  applyFailure,
  detectServerLayout,
  extractTarGz,
  pendingPath,
  readCurrentLink,
  verifyPayload,
  type PendingAppDir,
  type PendingUpdate,
  type ServerInstall,
  type ServerInstallOptions,
  type ServerLayout,
} from "./install-fs.js";

export { SERVER_RESTART_CODE, detectServerLayout, extractTarGz, markUpdateHealthy } from "./install-fs.js";
export type { ServerInstall, ServerInstallOptions, ServerLayout } from "./install-fs.js";

export function createServerInstall(opts: ServerInstallOptions): ServerInstall {
  const env = opts.env ?? process.env;
  const baseDir = resolve(opts.baseDir ?? process.cwd());
  const layout = detectServerLayout({ baseDir, env });
  const fetchImpl = opts.fetchImpl ?? fetch;
  const extract = opts.extract ?? extractTarGz;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const restartDelayMs = opts.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS;
  const waitForIdle = opts.waitForIdle ?? (async () => undefined);
  const now = opts.now ?? Date.now;
  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  const downloadTimeoutMs = opts.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;

  function writePending(pending: PendingUpdate): void {
    mkdirSync(join(opts.dataDir, "update"), { recursive: true });
    writeFileAtomicSync(pendingPath(opts.dataDir), JSON.stringify(pending));
  }

  function clearPending(): void {
    rmSync(pendingPath(opts.dataDir), { force: true });
  }

  async function download(url: string, file: string, asset: NonNullable<UpdateManifest["server"]>): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), downloadTimeoutMs);
    try {
      const response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { accept: "application/octet-stream" },
      });
      if (!response.ok) throw new Error(`The update download responded with status ${response.status}.`);
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > asset.size) {
        throw new Error("The update download failed verification.");
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length !== asset.size) throw new Error("The update download failed verification.");
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hash.toLowerCase() !== asset.sha256.toLowerCase()) {
        throw new Error("The update download failed verification.");
      }
      writeFileSync(file, bytes);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error("The update download timed out.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function stageCodeVolume(
    target: Extract<ServerLayout, { kind: "code-volume" }>,
    version: string,
    archive: string,
  ): string {
    const releases = join(target.codeDir, "releases");
    mkdirSync(releases, { recursive: true });
    const releaseDir = join(releases, version);
    rmSync(releaseDir, { recursive: true, force: true });
    mkdirSync(releaseDir, { recursive: true });
    try {
      extract(archive, releaseDir);
      verifyPayload(releaseDir);
      // The release carries its own protocol build; keep it resolvable from the release code.
      const protocol = join(releaseDir, "packages", "protocol");
      const linked = join(releaseDir, "node_modules", "@kou", "protocol");
      mkdirSync(linked, { recursive: true });
      cpSync(join(protocol, "package.json"), join(linked, "package.json"));
      cpSync(join(protocol, "dist"), join(linked, "dist"), { recursive: true });
    } catch (err) {
      rmSync(releaseDir, { recursive: true, force: true });
      throw err;
    }
    return releaseDir;
  }

  function stageAppDir(
    target: Extract<ServerLayout, { kind: "app-dir" }>,
    version: string,
    archive: string,
  ): string {
    const stageDir = join(target.appRoot, `.update-${version}`);
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });
    try {
      extract(archive, stageDir);
      verifyPayload(stageDir);
    } catch (err) {
      rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }
    return stageDir;
  }

  function swapCodeVolume(
    target: Extract<ServerLayout, { kind: "code-volume" }>,
    version: string,
    releaseDir: string,
  ): void {
    const link = join(target.codeDir, "current");
    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(link);
    } catch {
      existing = null;
    }
    if (existing !== null && !existing.isSymbolicLink()) {
      rmSync(releaseDir, { recursive: true, force: true });
      throw new Error("The update could not be applied.");
    }
    const previous = existing !== null ? readCurrentLink(link) : null;
    writePending({
      kind: "code-volume",
      version,
      codeDir: target.codeDir,
      releaseDir,
      previous,
      at: now(),
    });
    const tmp = join(target.codeDir, `.current-${process.pid}`);
    rmSync(tmp, { force: true });
    let removedLink = false;
    try {
      symlinkSync(join("releases", version), tmp, "dir");
      try {
        renameSync(tmp, link);
      } catch {
        // Windows cannot rename a symlink over an existing directory symlink.
        unlinkSync(link);
        removedLink = true;
        renameSync(tmp, link);
      }
    } catch {
      rmSync(tmp, { force: true });
      if (removedLink && previous !== null) {
        try {
          symlinkSync(previous, link, "dir");
        } catch {
          // Best effort: the supervisor still has the pending record until it is cleared.
        }
      }
      rmSync(releaseDir, { recursive: true, force: true });
      clearPending();
      throw new Error("The update could not be applied.");
    }
  }

  function swapAppDir(
    target: Extract<ServerLayout, { kind: "app-dir" }>,
    version: string,
    stageDir: string,
  ): void {
    const backupDir = join(target.appRoot, ".update-backup");
    rmSync(backupDir, { recursive: true, force: true });
    mkdirSync(backupDir, { recursive: true });
    const items = SWAPPED_ITEMS.filter((rel) => existsSync(join(stageDir, rel))).map((rel) => {
      const destination = join(target.appRoot, rel);
      return {
        source: join(stageDir, rel),
        target: destination,
        backup: join(backupDir, rel),
        hadBackup: existsSync(destination),
      };
    });
    const pending: PendingAppDir = {
      kind: "app-dir",
      version,
      appRoot: target.appRoot,
      backupDir,
      stageDir,
      items: items.map(({ target: destination, backup, hadBackup }) => ({
        target: destination,
        backup,
        hadBackup,
      })),
      at: now(),
    };
    const done: Array<{
      item: (typeof items)[number];
      backedUp: boolean;
      installed: boolean;
    }> = [];
    // Rollback skips untouched targets whose backup does not exist yet.
    writePending(pending);
    try {
      for (const item of items) {
        const state = { item, backedUp: false, installed: false };
        done.push(state);
        if (item.hadBackup) {
          mkdirSync(dirname(item.backup), { recursive: true });
          renameSync(item.target, item.backup);
          state.backedUp = true;
        }
        renameSync(item.source, item.target);
        state.installed = true;
      }
    } catch {
      for (const state of done.reverse()) {
        if (state.installed) rmSync(state.item.target, { recursive: true, force: true });
        if (state.backedUp) renameSync(state.item.backup, state.item.target);
      }
      rmSync(backupDir, { recursive: true, force: true });
      rmSync(stageDir, { recursive: true, force: true });
      clearPending();
      throw new Error("The update could not be applied.");
    }
    rmSync(stageDir, { recursive: true, force: true });
  }

  async function run(
    target: ServerLayout,
    manifest: UpdateManifest,
    asset: NonNullable<UpdateManifest["server"]>,
  ): Promise<void> {
    const downloads = join(opts.dataDir, "update", "downloads");
    mkdirSync(downloads, { recursive: true });
    const archive = join(downloads, `${manifest.version}-${basename(asset.file)}`);
    const url = updateAssetUrl(opts.feedUrl, manifest.version, asset.file);
    try {
      log.info(`[update] downloading ${manifest.version} from ${url}`);
      await download(url, archive, asset);
      const staged =
        target.kind === "code-volume"
          ? stageCodeVolume(target, manifest.version, archive)
          : stageAppDir(target, manifest.version, archive);
      await waitForIdle();
      if (target.kind === "code-volume") {
        swapCodeVolume(target, manifest.version, staged as string);
      } else {
        swapAppDir(target, manifest.version, staged as string);
      }
      log.info(`[update] ${manifest.version} staged; restarting`);
    } finally {
      rmSync(archive, { force: true });
    }
    if (restartDelayMs <= 0) {
      exit(SERVER_RESTART_CODE);
    } else {
      setTimeout(() => exit(SERVER_RESTART_CODE), restartDelayMs);
    }
  }

  return {
    layout,
    canApply(manifest: UpdateManifest): boolean {
      return applyFailure(layout, manifest, nodeVersion) === "";
    },
    apply(manifest: UpdateManifest, report: ApplyReporter): void {
      const failure = applyFailure(layout, manifest, nodeVersion);
      if (failure !== "" || layout === null || manifest.server === undefined) {
        throw new Error(failure === "" ? "This update has no server package." : failure);
      }
      const asset = manifest.server;
      void run(layout, manifest, asset).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`[update] ${message}`);
        report(message);
      });
    },
  };
}
