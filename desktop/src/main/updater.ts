import { restoreDatabase } from "../../../scripts/restore-database.mjs";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  writeFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { UpdateStatus } from "../shared/update";
import {
  compareVersions,
  DEFAULT_TTL_MS,
  DOWNLOAD_TIMEOUT_MS,
  DEFAULT_UPDATE_FEED_URL,
  extractZip,
  FEED_TIMEOUT_MS,
  parseManifest,
  UPDATE_PUBLIC_KEY,
  verifySignature,
  type UpdateManifest,
  type UpdaterHooks,
  type UpdaterOptions,
} from "./updater-manifest";

export { DEFAULT_UPDATE_FEED_URL, waitForServerIdle, writeBridgeStatus } from "./updater-manifest";
export type { UpdaterHooks, UpdaterOptions } from "./updater-manifest";

const removeTree = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 3 });

export class DesktopUpdater {
  private readonly userDataDir: string;
  private readonly resourcesDir: string | null;
  private readonly dataDir: string | null;
  private readonly feedUrl: string;
  private readonly updatePublicKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly hooks: UpdaterHooks | undefined;
  private readonly extract: NonNullable<UpdaterOptions["extract"]>;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly onStatus: ((status: UpdateStatus) => void) | undefined;
  private current: string;
  private manifest: UpdateManifest | null = null;
  private checkedAt = 0;
  private error: string | undefined;
  private errorCode: string | undefined;
  private state: UpdateStatus["state"] = "idle";
  private busy = false;
  private downloadedVersion: string | null = null;
  private downloadTask: Promise<void> | null = null;
  private applyTask: Promise<UpdateStatus> | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private requestTimer: NodeJS.Timeout | null = null;

  constructor(opts: UpdaterOptions) {
    this.current = opts.version;
    this.userDataDir = opts.userDataDir;
    this.resourcesDir = opts.resourcesDir;
    this.dataDir = opts.dataDir;
    const configured = process.env["KOU_UPDATE_URL"]?.trim();
    this.feedUrl =
      opts.feedUrl ??
      (configured !== undefined && configured !== "" ? configured : DEFAULT_UPDATE_FEED_URL);
    this.updatePublicKey = opts.updatePublicKey ?? UPDATE_PUBLIC_KEY;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.hooks = opts.hooks;
    this.extract = opts.extract ?? extractZip;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.onStatus = opts.onStatus;
  }

  currentVersion(): string {
    return this.current;
  }

  start(): void {
    void this.status().catch(() => undefined);
    this.checkTimer = setInterval(() => void this.status().catch(() => undefined), this.ttlMs);
    if (this.dataDir !== null) {
      this.requestTimer = setInterval(() => this.pollRequest(), 1000);
    }
  }

  stop(): void {
    if (this.checkTimer) clearInterval(this.checkTimer);
    if (this.requestTimer) clearInterval(this.requestTimer);
    this.checkTimer = null;
    this.requestTimer = null;
  }

  async status(force = false): Promise<UpdateStatus> {
    if (force || this.manifest === null || this.now() - this.checkedAt >= this.ttlMs) {
      await this.refresh();
    }
    return this.snapshot();
  }

  async apply(): Promise<UpdateStatus> {
    if (this.applyTask !== null) return this.applyTask;
    this.applyTask = this.runApply().finally(() => {
      this.applyTask = null;
    });
    return this.applyTask;
  }

  private async refresh(): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(this.feedUrl, {
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(`The update feed responded with status ${response.status}.`);
      const payload = (await response.json()) as unknown;
      const manifest = parseManifest(payload);
      if (manifest === null) throw new Error("The update feed returned an invalid manifest.");
      if (!verifySignature(payload, this.updatePublicKey)) throw new Error("The update manifest signature is invalid.");
      this.manifest = manifest;
      this.error = undefined;
      this.errorCode = undefined;
      this.checkedAt = this.now();
      if (compareVersions(manifest.version, this.current) > 0 && manifest.desktop !== undefined && this.canApply()) {
        const ready = this.downloadedVersion === manifest.version;
        if (ready && this.state !== "applying") {
          this.state = "ready";
        } else if (!ready && this.downloadTask === null && this.state !== "applying") {
          this.startDownload(manifest);
        }
      } else if (this.state !== "applying" && this.state !== "downloading") {
        this.state = "idle";
      }
    } catch (err) {
      this.error =
        err instanceof Error && err.name === "AbortError"
          ? "The update feed timed out."
          : err instanceof Error
            ? err.message
            : String(err);
      this.errorCode =
        err instanceof Error && err.name === "AbortError"
          ? "feed-timeout"
          : this.error === "The update feed returned an invalid manifest."
            ? "invalid-manifest"
            : this.error === "The update manifest signature is invalid."
              ? "signature-invalid"
              : /^The update feed responded with status \d+\.$/.test(this.error ?? "")
                ? "feed-status"
                : undefined;
      this.checkedAt = this.now();
    } finally {
      clearTimeout(timer);
      this.emit();
    }
  }

  private canApply(): boolean {
    return this.resourcesDir !== null && this.hooks !== undefined;
  }

  private assetUrl(version: string, file: string): string {
    if (this.feedUrl.endsWith("/latest/download/kou-update.json")) {
      return this.feedUrl.replace(
        /\/latest\/download\/kou-update\.json$/,
        `/download/v${version}/${encodeURIComponent(file)}`,
      );
    }
    return new URL(file, this.feedUrl).toString();
  }

  private updateDir(version: string): string {
    return join(this.userDataDir, "updates", version);
  }

  private startDownload(manifest: UpdateManifest): void {
    const asset = manifest.desktop;
    if (asset === undefined || this.downloadTask !== null) return;
    const dir = this.updateDir(manifest.version);
    const zipPath = join(dir, asset.file);
    const stageDir = join(dir, "staged");
    this.state = "downloading";
    this.error = undefined;
    this.errorCode = undefined;
    this.emit();
    this.downloadTask = (async () => {
      try {
        await removeTree(dir);
        mkdirSync(dir, { recursive: true });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
        try {
          const response = await this.fetchImpl(this.assetUrl(manifest.version, asset.file), {
            signal: controller.signal,
          });
          if (!response.ok || response.body === null) {
            throw new Error(`The update download responded with status ${response.status}.`);
          }
          const hash = createHash("sha256");
          let bytes = 0;
          await pipeline(
            Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
            async function* (source: AsyncIterable<Uint8Array>) {
              for await (const chunk of source) {
                hash.update(chunk);
                bytes += chunk.length;
                yield chunk;
              }
            },
            createWriteStream(zipPath),
          );
          if (bytes !== asset.size || hash.digest("hex") !== asset.sha256) {
            throw new Error("The update download failed verification.");
          }
          await this.extract(zipPath, stageDir);
          if (!existsSync(join(stageDir, "app")) || !existsSync(join(stageDir, "server"))) {
            throw new Error("The update package is incomplete.");
          }
          rmSync(zipPath, { force: true });
          this.downloadedVersion = manifest.version;
          this.state = "ready";
          this.error = undefined;
          this.errorCode = undefined;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        await removeTree(dir).catch(() => undefined);
        this.downloadedVersion = null;
        this.state = "failed";
        const timedOut = err instanceof Error && err.name === "AbortError";
        const message = err instanceof Error ? err.message : String(err);
        this.error = timedOut ? "The update download timed out." : message;
        this.errorCode = timedOut
            ? "download-timeout"
            : this.error === "The update download failed verification."
              ? "download-verification"
              : this.error === "The update package is incomplete."
                ? "incomplete"
                : /^The update download responded with status \d+\.$/.test(this.error ?? "")
                  ? "download-status"
                  : undefined;
      } finally {
        this.downloadTask = null;
        const latest = this.manifest;
        // A newer release was published while this one was downloading.
        if (latest !== null && latest.version !== manifest.version) this.startDownload(latest);
        else this.emit();
      }
    })();
  }

  private async runApply(): Promise<UpdateStatus> {
    const manifest = this.manifest;
    if (manifest === null || compareVersions(manifest.version, this.current) <= 0) {
      throw new Error("No update is available.");
    }
    if (this.downloadTask !== null) await this.downloadTask;
    if (
      this.downloadedVersion !== manifest.version ||
      !this.canApply() ||
      this.resourcesDir === null ||
      this.hooks === undefined ||
      manifest.desktop === undefined
    ) {
      throw new Error("The update is not ready yet.");
    }
    const resources = this.resourcesDir;
    const hooks = this.hooks;
    const stageDir = join(this.updateDir(manifest.version), "staged");
    this.state = "applying";
    this.error = undefined;
    this.busy = hooks.waitForIdle !== undefined;
    this.emit();
    await hooks.waitForIdle?.();
    this.busy = false;
    this.emit();
    let marker: string | undefined;
    let committed = false;
    const moved: Array<{ name: string; hadPrevious: boolean }> = [];
    try {
      await hooks.stopServer();
      for (const name of ["app", "server"]) {
        const source = join(stageDir, name);
        if (!existsSync(source)) throw new Error("The update package is incomplete.");
        const target = join(resources, name);
        const previous = `${target}.prev`;
        await removeTree(previous);
        const hadPrevious = existsSync(target);
        if (hadPrevious) renameSync(target, previous);
        moved.push({ name, hadPrevious });
        renameSync(source, target);
      }
      if (this.dataDir) {
        const dir = join(this.dataDir, "update");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, "pending.json");
        writeFileSync(path, JSON.stringify({ kind: "desktop", version: manifest.version }), { flag: "wx" });
        marker = path;
      }
      await hooks.loadRuntime?.();
      if (!(await hooks.startServer())) throw new Error("The updated server did not start.");
      committed = true;
      if (marker) rmSync(marker, { force: true });
      this.current = manifest.version;
      this.downloadedVersion = null;
      this.state = "idle";
      this.error = undefined;
      this.errorCode = undefined;
      this.emit();
      hooks.reloadRenderer();
      await this.removeLeftovers(resources);
      return this.snapshot();
    } catch (err) {
      if (committed) throw err;
      this.state = "failed";
      // The swap consumed the staged files: the next check downloads them again.
      this.downloadedVersion = null;
      await hooks.stopServer(true);
      // A server that has committed startup can already have accepted new work.
      const undo = !marker || existsSync(marker);
      if (undo) {
        if (marker && this.dataDir) {
          const pending = JSON.parse(readFileSync(marker, "utf8"));
          if (pending.databaseBackup) restoreDatabase(this.dataDir, pending.databaseBackup);
        }
        for (const item of moved.reverse()) {
          const target = join(resources, item.name);
          rmSync(target, { recursive: true, force: true });
          if (item.hadPrevious) renameSync(target + ".prev", target);
        }
        if (marker) rmSync(marker);
        await hooks.restoreRuntime?.();
      }
      await hooks.startServer().catch(() => false);
      if (!undo) hooks.reloadRenderer();
      this.error = err instanceof Error ? err.message : String(err);
      this.errorCode =
        this.error === "No update is available."
          ? "none"
          : this.error === "The update is not ready yet."
            ? "not-ready"
            : this.error === "The updated server did not start."
              ? "server-start"
              : this.error === "The update package could not be extracted."
                ? "extract"
                : undefined;
      this.emit();
      throw err;
    }
  }

  /** Thousands of files: they go after the window is back, and never undo a healthy update. */
  private async removeLeftovers(resources: string): Promise<void> {
    const downloads = join(this.userDataDir, "updates");
    const discarded = `${downloads}.prev`;
    try {
      // The replaced runtime may already be downloading a newer release into the same folder.
      renameSync(downloads, discarded);
    } catch {
      // A leftover of an earlier cleanup is removed below.
    }
    await Promise.allSettled(
      [join(resources, "app.prev"), join(resources, "server.prev"), discarded].map(removeTree),
    );
  }

  private pollRequest(): void {
    if (this.dataDir === null) return;
    const file = join(this.dataDir, "update", "request.json");
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
      // One request, one update: a leftover file must not install a later release on its own.
      rmSync(file, { force: true });
    } catch {
      return;
    }
    if (raw === "") return;
    const latest = this.manifest?.version ?? null;
    if (latest === null || compareVersions(latest, this.current) <= 0) return;
    void this.apply().catch(() => undefined);
  }

  private snapshot(): UpdateStatus {
    const latest = this.manifest?.version ?? null;
    const available = latest !== null && compareVersions(latest, this.current) > 0;
    return {
      current: this.current,
      latest,
      available,
      ...(this.manifest?.notes !== undefined ? { notes: this.manifest.notes } : {}),
      canUpdate: available && this.canApply() && this.manifest?.desktop !== undefined,
      state: this.state,
      ...(this.busy ? { busy: true } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
      ...(this.errorCode !== undefined ? { errorCode: this.errorCode } : {}),
      ...(this.checkedAt > 0 ? { checkedAt: new Date(this.checkedAt).toISOString() } : {}),
    };
  }

  private emit(): void {
    this.onStatus?.(this.snapshot());
  }
}
