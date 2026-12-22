import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { UpdateManifestSchema } from "@kou/protocol";
import { log } from "../logger.js";
import { extractTarGz } from "../update/server-install.js";
import { resolveUpdateFeedUrl, updateAssetUrl } from "../update/service.js";
import { verifyManifestSignature } from "../update/signature.js";
import {
  hasRuntimeFiles,
  matchesIntegrity,
  readRuntimePackagesManifest,
  sha256Hex,
  usableRuntime,
  writeRuntimePointer,
  type LocalRuntimeOptions,
} from "./files.js";

const FEED_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

async function fetchRuntimePackage(url: string, fetchImpl: typeof fetch): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`The local runtime package download responded with status ${response.status}.`);
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("The local runtime download timed out.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Installs the runtime from the public npm registry using the integrity-pinned manifest. */
export async function installRuntimePackages(
  runtimeRoot: string,
  manifestPath: string,
  opts: LocalRuntimeOptions,
): Promise<string> {
  if ((opts.platform ?? process.platform) !== "win32" || (opts.arch ?? process.arch) !== "x64") {
    throw new Error("The local model runtime is not bundled on this platform.");
  }
  const manifest = readRuntimePackagesManifest(manifestPath);
  const hash = sha256Hex(Buffer.from(JSON.stringify(manifest)));
  const targetDir = join(runtimeRoot, hash);
  if (!usableRuntime(targetDir, runtimeRoot)) {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const extract = opts.extract ?? extractTarGz;
    const tmpRoot = join(runtimeRoot, `.tmp-${process.pid}-${Date.now()}`);
    const stageDir = join(tmpRoot, "stage");
    const archivesDir = join(tmpRoot, "archives");
    mkdirSync(stageDir, { recursive: true });
    mkdirSync(archivesDir, { recursive: true });
    try {
      for (let index = 0; index < manifest.packages.length; index += 1) {
        const entry = manifest.packages[index]!;
        const bytes = await fetchRuntimePackage(entry.resolved, fetchImpl);
        if (!matchesIntegrity(bytes, entry.integrity)) {
          throw new Error(`The local runtime package ${entry.dir} failed verification.`);
        }
        const archive = join(archivesDir, `${index}.tgz`);
        writeFileSync(archive, bytes);
        const extractDir = join(archivesDir, `${index}`);
        mkdirSync(extractDir, { recursive: true });
        extract(archive, extractDir);
        const unpacked = join(extractDir, "package");
        if (!existsSync(join(unpacked, "package.json"))) {
          throw new Error(`The local runtime package ${entry.dir} could not be extracted.`);
        }
        const dest = join(stageDir, "node_modules", ...entry.dir.split("/"));
        mkdirSync(dirname(dest), { recursive: true });
        renameSync(unpacked, dest);
      }
      if (!hasRuntimeFiles(stageDir)) throw new Error("The local runtime package is incomplete.");
      mkdirSync(runtimeRoot, { recursive: true });
      rmSync(targetDir, { recursive: true, force: true });
      renameSync(stageDir, targetDir);
      log.info(
        `[local-runtime] installed local model runtime from npm (${manifest.packages.length} packages)`,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
  writeRuntimePointer(runtimeRoot, targetDir, hash);
  return targetDir;
}

async function fetchRuntimeManifest(
  feedUrl: string,
  fetchImpl: typeof fetch,
  updatePublicKey?: string,
): Promise<ReturnType<typeof UpdateManifestSchema.parse>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
  try {
    const response = await fetchImpl(feedUrl, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`The local runtime feed responded with status ${response.status}.`);
    // The signature covers the manifest as published, including fields this version does not know.
    const published = (await response.json()) as Record<string, unknown>;
    const parsed = UpdateManifestSchema.safeParse(published);
    if (!parsed.success) throw new Error("The local runtime feed returned an invalid manifest.");
    if (!verifyManifestSignature(published, updatePublicKey)) {
      throw new Error("The local runtime manifest signature is invalid.");
    }
    return parsed.data;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("The local runtime feed timed out.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadRuntime(
  dataDir: string,
  runtimeRoot: string,
  opts: LocalRuntimeOptions,
  existing: { dir: string; sha256?: string } | null,
): Promise<string> {
  if ((opts.platform ?? process.platform) !== "win32" || (opts.arch ?? process.arch) !== "x64") {
    throw new Error("The local model runtime is not bundled on this platform.");
  }
  const reuseExisting = (): string => {
    if (existing === null) throw new Error("No existing runtime.");
    writeRuntimePointer(runtimeRoot, existing.dir, existing.sha256 ?? "");
    return existing.dir;
  };
  const feedUrl = opts.feedUrl ?? resolveUpdateFeedUrl();
  const fetchImpl = opts.fetchImpl ?? fetch;
  let manifest: ReturnType<typeof UpdateManifestSchema.parse>;
  try {
    manifest = await fetchRuntimeManifest(feedUrl, fetchImpl, opts.updatePublicKey);
  } catch (err) {
    if (existing !== null) return reuseExisting();
    throw err;
  }
  const asset = manifest.localRuntime;
  if (asset === undefined) {
    if (existing !== null) return reuseExisting();
    throw new Error("This release has no local model runtime package.");
  }
  const targetDir = join(runtimeRoot, asset.sha256);
  if (!usableRuntime(targetDir, runtimeRoot)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    let bytes: Buffer;
    try {
      const url = updateAssetUrl(feedUrl, manifest.version, asset.file);
      const response = await fetchImpl(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`The local runtime download responded with status ${response.status}.`);
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > asset.size) {
        throw new Error("The local runtime download failed verification.");
      }
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error("The local runtime download timed out.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (bytes.length !== asset.size) throw new Error("The local runtime download failed verification.");
    if (sha256Hex(bytes) !== asset.sha256.toLowerCase()) {
      throw new Error("The local runtime download failed verification.");
    }
    const tmpDir = join(runtimeRoot, `.tmp-${process.pid}-${Date.now()}`);
    const archive = `${tmpDir}.tar.gz`;
    const extract = opts.extract ?? extractTarGz;
    mkdirSync(tmpDir, { recursive: true });
    try {
      writeFileSync(archive, bytes);
      extract(archive, tmpDir);
      if (!hasRuntimeFiles(tmpDir)) throw new Error("The local runtime package is incomplete.");
      rmSync(targetDir, { recursive: true, force: true });
      renameSync(tmpDir, targetDir);
      log.info(`[local-runtime] downloaded local model runtime ${manifest.version} (${(bytes.length / 1048576).toFixed(1)} MB)`);
    } finally {
      rmSync(archive, { force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  writeRuntimePointer(runtimeRoot, targetDir, asset.sha256);
  return targetDir;
}
