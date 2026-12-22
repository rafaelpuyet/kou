// Update feed: reads the release manifest, compares it with the running product version and
// exposes the status; applying is delegated to whoever owns the installation (desktop host,
// Docker code volume or bare-metal folder).
import {
  UpdateManifestSchema,
  compareVersions,
  type UpdateManifest,
  type UpdateStatus,
} from "@kou/protocol";
import { PRODUCT_VERSION } from "../version.js";
import { verifyManifestSignature } from "./signature.js";

export const DEFAULT_UPDATE_FEED_URL =
  "https://updates.kouagent.dev/latest/download/kou-update.json";

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const FEED_TIMEOUT_MS = 10_000;

/** Release feed URL: explicit override, then KOU_UPDATE_URL, then the public release feed. */
export function resolveUpdateFeedUrl(override?: string): string {
  if (override !== undefined && override.trim() !== "") return override.trim();
  const configured = process.env["KOU_UPDATE_URL"]?.trim();
  return configured !== undefined && configured !== "" ? configured : DEFAULT_UPDATE_FEED_URL;
}

/** Where a release asset lives, given the feed URL and the version it belongs to. */
export function updateAssetUrl(feedUrl: string, version: string, file: string): string {
  const trimmed = feedUrl.replace(/\/+$/, "");
  const marker = "/latest/download/";
  const index = trimmed.indexOf(marker);
  if (index !== -1) {
    return `${trimmed.slice(0, index)}/download/v${version}/${encodeURIComponent(file)}`;
  }
  // Assets live next to the manifest; a trailing slash marks a directory feed.
  const base = feedUrl.endsWith("/") ? feedUrl : trimmed;
  return new URL(file, base).toString();
}

/** Reports an asynchronous apply failure back to the service so status shows it. */
export type ApplyReporter = (error: string) => void;

export interface UpdateServiceOptions {
  current?: string;
  feedUrl?: string;
  /** Base64 raw Ed25519 public key; defaults to the embedded release key. */
  updatePublicKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  /** Applies the update; absent when this installation cannot update itself. */
  apply?: (manifest: UpdateManifest, report: ApplyReporter) => void | Promise<void>;
  /** Extra applicability check (dependencies, runtime); defaults to true. */
  canApply?: (manifest: UpdateManifest) => boolean;
}

export class UpdateService {
  private readonly current: string;
  private readonly feedUrl: string;
  private readonly updatePublicKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly applyUpdate:
    | ((manifest: UpdateManifest, report: ApplyReporter) => void | Promise<void>)
    | undefined;
  private readonly canApplyFn: ((manifest: UpdateManifest) => boolean) | undefined;
  private manifest: UpdateManifest | null = null;
  private checkedAt = 0;
  private error: string | undefined;
  private state: UpdateStatus["state"] = "idle";

  constructor(opts: UpdateServiceOptions = {}) {
    this.current = opts.current ?? PRODUCT_VERSION;
    this.feedUrl = resolveUpdateFeedUrl(opts.feedUrl);
    this.updatePublicKey = opts.updatePublicKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.applyUpdate = opts.apply;
    this.canApplyFn = opts.canApply;
  }

  async status(force = false): Promise<UpdateStatus> {
    if (force || this.manifest === null || this.now() - this.checkedAt >= this.ttlMs) await this.refresh();
    return this.snapshot();
  }

  async apply(): Promise<UpdateStatus> {
    if (this.state === "applying") return this.snapshot();
    if (this.manifest === null || this.now() - this.checkedAt >= this.ttlMs) await this.refresh();
    const manifest = this.manifest;
    if (manifest === null || compareVersions(manifest.version, this.current) <= 0) {
      throw new Error("No update is available.");
    }
    if (this.applyUpdate === undefined) {
      throw new Error("This instance cannot update itself.");
    }
    if (this.canApplyFn !== undefined && !this.canApplyFn(manifest)) {
      throw new Error("This update cannot be applied automatically on this instance.");
    }
    this.state = "applying";
    this.error = undefined;
    const report: ApplyReporter = (message) => {
      this.state = "failed";
      this.error = message;
    };
    try {
      await this.applyUpdate(manifest, report);
    } catch (err) {
      this.state = "failed";
      this.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
    return this.snapshot();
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
      // The signature covers the manifest as published, including fields this version does not know.
      const published = (await response.json()) as Record<string, unknown>;
      const parsed = UpdateManifestSchema.safeParse(published);
      if (!parsed.success) throw new Error("The update feed returned an invalid manifest.");
      if (!verifyManifestSignature(published, this.updatePublicKey)) {
        throw new Error("The update manifest signature is invalid.");
      }
      this.manifest = parsed.data;
      this.error = undefined;
    } catch (err) {
      this.manifest = null;
      this.error =
        err instanceof Error && err.name === "AbortError"
          ? "The update feed timed out."
          : err instanceof Error
            ? err.message
            : String(err);
    } finally {
      clearTimeout(timer);
      this.checkedAt = this.now();
    }
  }

  private snapshot(): UpdateStatus {
    const latest = this.manifest?.version ?? null;
    const available = latest !== null && compareVersions(latest, this.current) > 0;
    const applicable =
      this.applyUpdate !== undefined &&
      this.manifest !== null &&
      (this.canApplyFn?.(this.manifest) ?? true);
    return {
      current: this.current,
      latest,
      available,
      ...(this.manifest?.notes !== undefined && this.manifest.notes !== ""
        ? { notes: this.manifest.notes }
        : {}),
      canUpdate: applicable && available,
      state: this.state,
      ...(this.error !== undefined ? { error: this.error } : {}),
      ...(this.checkedAt > 0 ? { checkedAt: new Date(this.checkedAt).toISOString() } : {}),
    };
  }
}

export function createUpdateService(opts: UpdateServiceOptions = {}): UpdateService {
  return new UpdateService(opts);
}
