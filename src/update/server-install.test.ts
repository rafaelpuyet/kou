// Server self-update: Docker code volume and supervised app folder. Covers
// compatibility gates, atomic swap, cleanup once the new version boots, and the
// supervisor's rollback of a pending swap.
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { UpdateManifestSchema, type UpdateManifest } from "@kou/protocol";
import { withDir } from "../testing/toolkit.js";
import { lockHash } from "./lock-hash.js";
import { UpdateService } from "./service.js";
import { SERVER_RESTART_CODE, createServerInstall, markUpdateHealthy } from "./server-install.js";
import { resolveEntry, rollbackPending } from "../../scripts/serve.mjs";

const ARCHIVE = Buffer.from("fake-server-archive");
const KEYS = generateKeyPairSync("ed25519");
const PUBLIC_KEY = KEYS.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const FEED = "https://feed.test/kou-update.json";
const lockAt = (version: string, dep = "1.0.0"): string =>
  JSON.stringify({ version, lockfileVersion: 3, packages: { "": { version }, "node_modules/dep": { version: dep } } }, null, 2);
const LOCK = lockAt("1.0.0");
const read = (path: string) => readFileSync(path, "utf8");
const json = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const urlOf = (input: string | URL | Request): string => typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
const archiveResponse = (): Response => new Response(new Uint8Array(ARCHIVE), { status: 200 });

function writeTree(root: string, files: Record<string, string>, skip: string[] = []): void {
  for (const [rel, content] of Object.entries(files)) {
    if (skip.includes(rel)) continue;
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

function signedManifest(manifest: unknown): string {
  const unsigned = { ...(manifest as Record<string, unknown>) };
  delete unsigned["signature"];
  const normalized = UpdateManifestSchema.parse(unsigned);
  return JSON.stringify({ ...normalized, signature: sign(null, Buffer.from(JSON.stringify(normalized)), KEYS.privateKey).toString("base64") });
}

function manifest(extra: { depsHash?: string; node?: string } = {}, version = "99.0.0"): UpdateManifest {
  return UpdateManifestSchema.parse({
    version, notes: "Lightning refresh",
    server: { file: `kou-server-${version}.tar.gz`, sha256: sha256(ARCHIVE), size: ARCHIVE.length, ...extra },
  });
}

/** Stands in for `tar -xzf`: writes the files a server package carries. */
function writePayload(dest: string, skip: string[] = []): void {
  writeTree(dest, {
    "src/index.ts": "// new server\n",
    "packages/protocol/package.json": JSON.stringify({ name: "@kou/protocol", version: "99.0.0" }),
    "packages/protocol/dist/index.js": "export {};\n",
    "package.json": JSON.stringify({ name: "kou", version: "99.0.0" }),
    "package-lock.json": '{"lockfileVersion":3,"updated":true}',
  }, skip);
}

async function waitFor<T>(check: () => Promise<T | null>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function installIn(baseDir: string, dataDir: string, env: Record<string, string>, extra: Partial<Parameters<typeof createServerInstall>[0]> = {}) {
  return createServerInstall({
    dataDir, baseDir, env, feedUrl: FEED, nodeVersion: "22.0.0",
    fetchImpl: async () => archiveResponse(), extract: (_archive, dest) => writePayload(dest), ...extra,
  });
}

/** Lays out a code-volume install whose lock matches the manifest depsHash. */
function codeVolume(baseDir: string, codeDir: string, dataDir: string, withCurrent = true): void {
  mkdirSync(baseDir, { recursive: true });
  mkdirSync(join(codeDir, "releases", "1.0.0", "src"), { recursive: true });
  writeFileSync(join(codeDir, "releases", "1.0.0", "src", "index.ts"), "// old\n");
  if (withCurrent) symlinkSync(join("releases", "1.0.0"), join(codeDir, "current"), "dir");
  writeFileSync(join(baseDir, "package-lock.json"), LOCK);
  mkdirSync(dataDir, { recursive: true });
}

describe("server self-update", () => {
  it("stages, swaps and cleans a Docker code-volume update", async () => {
    await withDir("kou-code-volume-", async (dir) => {
      const baseDir = join(dir, "app");
      const codeDir = join(dir, "code");
      const dataDir = join(dir, "data");
      codeVolume(baseDir, codeDir, dataDir);
      const urls: string[] = [];
      const exits: number[] = [];
      let idleCalls = 0;
      let restarted!: () => void;
      const restartedPromise = new Promise<void>((resolve) => { restarted = resolve; });
      const install = installIn(baseDir, dataDir, { KOU_CODE_DIR: codeDir }, {
        feedUrl: "https://updates.kouagent.dev/latest/download/kou-update.json",
        nodeVersion: "22.16.0", restartDelayMs: 0,
        fetchImpl: async (input) => { urls.push(urlOf(input)); return archiveResponse(); },
        extract: (archive, dest) => { assert.ok(existsSync(archive), "the archive is downloaded before extraction"); writePayload(dest); },
        waitForIdle: async () => { idleCalls += 1; },
        exit: (code) => { exits.push(code); restarted(); },
      });
      const update = manifest({ depsHash: lockHash(lockAt("99.0.0")), node: "22.0.0" });
      assert.deepEqual([install.layout?.kind, install.canApply(update)], ["code-volume", true]);
      const errors: string[] = [];
      install.apply(update, (message) => errors.push(message));
      await restartedPromise;
      assert.deepEqual([errors, exits, idleCalls], [[], [SERVER_RESTART_CODE], 1]);
      assert.deepEqual(urls, ["https://updates.kouagent.dev/download/v99.0.0/kou-server-99.0.0.tar.gz"]);
      assert.equal(readlinkSync(join(codeDir, "current")), join("releases", "99.0.0"));
      const release = join(codeDir, "releases", "99.0.0");
      assert.equal(read(join(release, "src", "index.ts")), "// new server\n");
      assert.ok(existsSync(join(release, "node_modules", "@kou", "protocol", "dist", "index.js")));
      const pending = json(join(dataDir, "update", "pending.json"));
      assert.deepEqual([pending["kind"], pending["version"], pending["previous"]], ["code-volume", "99.0.0", join("releases", "1.0.0")]);
      assert.equal(existsSync(join(dataDir, "update", "downloads", "99.0.0-kou-server-99.0.0.tar.gz")), false);
      markUpdateHealthy(dataDir, "1.0.0");
      assert.ok(existsSync(join(dataDir, "update", "pending.json")), "another version does not confirm the update");
      markUpdateHealthy(dataDir, "99.0.0");
      assert.deepEqual([existsSync(join(codeDir, "releases", "1.0.0")), existsSync(release), existsSync(join(dataDir, "update", "pending.json"))], [false, true, false]);
    });
  });

  it("runs a newer image instead of an older release left in the code volume", async () => {
    await withDir("kou-new-image-", async (dir) => {
      const image = join(dir, "app");
      const env = { KOU_CODE_DIR: join(dir, "code") };
      const entry = (root: string) => join(root, "src", "index.ts");
      const release = join(dir, "code", "current");
      writeTree(release, { "src/index.ts": "", "package.json": '{"version":"0.10.0"}' });
      writeTree(image, { "src/index.ts": "", "package.json": '{"version":"0.9.0"}' });
      assert.equal(resolveEntry(image, env), entry(release));
      writeTree(image, { "package.json": '{"version":"0.11.0"}' });
      assert.equal(resolveEntry(image, env), entry(image));
    });
  });

  it("refuses updates that need a new image, dependencies or runtime, and never marks them applicable", async () => {
    await withDir("kou-compat-", async (dir) => {
      const baseDir = join(dir, "app");
      const codeDir = join(dir, "code");
      const dataDir = join(dir, "data");
      writeTree(baseDir, { "src/index.ts": "// old\n", "packages/protocol/package.json": "{}", "package-lock.json": "lock-v1" });
      mkdirSync(codeDir, { recursive: true });
      const noop = (): void => undefined;
      const volume = installIn(baseDir, dataDir, { KOU_CODE_DIR: codeDir });
      const wrongDeps = manifest({ depsHash: lockHash(lockAt("99.0.0", "2.0.0")) });
      assert.equal(volume.canApply(wrongDeps), false);
      assert.throws(() => volume.apply(wrongDeps, noop), /needs a new Docker image/);
      const futureNode = manifest({ node: "24.0.0" });
      assert.equal(volume.canApply(futureNode), false);
      assert.throws(() => volume.apply(futureNode, noop), /needs Node\.js 24\.0\.0 or newer/);
      const noServer = UpdateManifestSchema.parse({ version: "99.0.0" });
      assert.equal(volume.canApply(noServer), false);
      assert.throws(() => volume.apply(noServer, noop), /no server package/);
      assert.throws(() => installIn(baseDir, dataDir, { KOU_SERVER_UPDATE: "1" }).apply(wrongDeps, noop), /needs new dependencies installed/);
      const unsupported = installIn(baseDir, dataDir, {});
      assert.deepEqual([unsupported.layout, unsupported.canApply(manifest())], [null, false]);
      assert.throws(() => unsupported.apply(manifest(), noop), /cannot update itself/);

      const service = new UpdateService({
        current: "1.0.0", feedUrl: FEED, updatePublicKey: PUBLIC_KEY,
        fetchImpl: async () => new Response(signedManifest(wrongDeps), { status: 200 }),
        canApply: (m) => volume.canApply(m), apply: (m, report) => volume.apply(m, report),
      });
      const status = await service.status();
      assert.deepEqual([status.available, status.canUpdate], [true, false]);
      await assert.rejects(() => service.apply(), /cannot be applied automatically/);
      assert.equal((await service.status()).state, "idle");
    });
  });

  it("surfaces apply failures and cleans up a staged update without swapping", async () => {
    await withDir("kou-report-", async (dir) => {
      const baseDir = join(dir, "app");
      const codeDir = join(dir, "code");
      const dataDir = join(dir, "data");
      codeVolume(baseDir, codeDir, dataDir, false);
      const valid = manifest();
      const tampered: UpdateManifest = { ...valid, server: { ...valid.server!, sha256: sha256("different") } };
      const fetchImpl: typeof fetch = async (input) =>
        urlOf(input).endsWith("kou-update.json") ? new Response(signedManifest(tampered), { status: 200 }) : archiveResponse();
      const install = installIn(baseDir, dataDir, { KOU_CODE_DIR: codeDir }, {
        fetchImpl, exit: () => assert.fail("a failed apply must not restart the server"),
      });
      const service = new UpdateService({
        current: "1.0.0", feedUrl: FEED, updatePublicKey: PUBLIC_KEY, fetchImpl,
        canApply: (m) => install.canApply(m), apply: (m, report) => install.apply(m, report),
      });
      assert.equal((await service.apply()).state, "applying");
      const failed = await waitFor(async () => {
        const status = await service.status();
        return status.state === "failed" ? status : null;
      });
      assert.equal(failed.error, "The update download failed verification.");
      assert.deepEqual([existsSync(join(codeDir, "current")), existsSync(join(codeDir, "releases", "99.0.0"))], [false, false]);
    });

    await withDir("kou-incomplete-", async (dir) => {
      const baseDir = join(dir, "app");
      const codeDir = join(dir, "code");
      const dataDir = join(dir, "data");
      codeVolume(baseDir, codeDir, dataDir);
      let reported!: (message: string) => void;
      const reportPromise = new Promise<string>((resolve) => { reported = resolve; });
      const install = installIn(baseDir, dataDir, { KOU_CODE_DIR: codeDir }, {
        extract: (_archive, dest) => writePayload(dest, ["packages/protocol/dist/index.js"]),
        exit: () => assert.fail("an incomplete package must not restart the server"),
      });
      install.apply(manifest(), (message) => reported(message));
      assert.equal(await reportPromise, "The update package is incomplete.");
      assert.equal(readlinkSync(join(codeDir, "current")), join("releases", "1.0.0"));
      assert.deepEqual([existsSync(join(codeDir, "releases", "99.0.0")), existsSync(join(dataDir, "update", "pending.json"))], [false, false]);
    });
  });

  it("refuses to publish an unsigned or untrusted release", () =>
    withDir("kou-manifest-", async dir => {
      const out = join(dir, "manifest.json");
      const args = ["--experimental-strip-types", "scripts/release-manifest.mjs",
        "--desktop", "package.json", "--server", "package.json", "--out", out];
      const otherKey = KEYS.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
      for (const key of ["", otherKey]) {
        const result = spawnSync(process.execPath, args, { encoding: "utf8", env: { KOU_UPDATE_SIGNING_KEY: key } });
        assert.equal(result.status, 1);
        assert.match(result.stderr, key ? /accepted by both/ : /is required/);
        assert.equal(existsSync(out), false);
      }
    }));

  it("restores a swap interrupted between backup and installation before boot", () =>
    withDir("kou-partial-swap-", async dir => {
      const appRoot = join(dir, "app");
      const dataDir = join(dir, "data");
      const backupDir = join(appRoot, ".update-backup");
      const stageDir = join(appRoot, ".update-stage");
      const files = { "src/index.ts": "old", "package.json": "{}" };
      writeTree(appRoot, files);
      writeTree(stageDir, { ...files, "src/index.ts": "new" });
      const items = ["src", "package.json"].map(rel => ({
        target: join(appRoot, rel), backup: join(backupDir, rel), hadBackup: true,
      }));
      writeTree(dataDir, { "update/pending.json": JSON.stringify({
        kind: "app-dir", appRoot, backupDir, stageDir, items, version: "99.0.0",
      }) });
      mkdirSync(backupDir);
      renameSync(join(appRoot, "src"), join(backupDir, "src"));
      assert.equal(rollbackPending(dataDir, true), true);
      assert.equal(read(join(appRoot, "src/index.ts")), "old");
      assert.equal(read(join(appRoot, "package.json")), "{}");
      assert.equal(rollbackPending(dataDir, true), false);
    }));

  it("swaps the app folder, rolls back pending changes and removes a first-update link", async () => {
    await withDir("kou-app-dir-", async (dir) => {
      const baseDir = join(dir, "app");
      const dataDir = join(dir, "data");
      writeTree(baseDir, {
        "src/index.ts": "// old\n",
        "packages/protocol/package.json": '{"name":"@kou/protocol"}',
        "package.json": '{"version":"1.0.0"}',
        "package-lock.json": LOCK,
      });
      let exited!: (code: number) => void;
      const exitedPromise = new Promise<number>((resolve) => { exited = resolve; });
      const install = installIn(baseDir, dataDir, { KOU_SERVER_UPDATE: "1" }, { restartDelayMs: 0, exit: exited });
      assert.equal(install.layout?.kind, "app-dir");
      const errors: string[] = [];
      install.apply(manifest({ depsHash: lockHash(LOCK) }), (message) => errors.push(message));
      assert.equal(await exitedPromise, SERVER_RESTART_CODE);
      assert.deepEqual(errors, []);
      assert.equal(read(join(baseDir, "src", "index.ts")), "// new server\n");
      assert.equal(read(join(baseDir, "package.json")), '{"name":"kou","version":"99.0.0"}');
      assert.equal(read(join(baseDir, ".update-backup", "src", "index.ts")), "// old\n");
      const pending = json(join(dataDir, "update", "pending.json"));
      assert.deepEqual([pending["kind"], pending["version"]], ["app-dir", "99.0.0"]);
      assert.ok((pending["items"] as Array<{ target: string; hadBackup: boolean }>).some((item) => item.target === join(baseDir, "src") && item.hadBackup));

      assert.equal(rollbackPending(dataDir, true), false, "a complete swap should boot first");
      // The updated server fails to boot: the supervisor restores the previous folder.
      assert.equal(rollbackPending(dataDir), true);
      assert.deepEqual(
        [read(join(baseDir, "src", "index.ts")), read(join(baseDir, "package.json")), read(join(baseDir, "package-lock.json"))],
        ["// old\n", '{"version":"1.0.0"}', LOCK],
      );
      assert.deepEqual([existsSync(join(baseDir, ".update-backup")), existsSync(join(dataDir, "update", "pending.json"))], [false, false]);
      const result = json(join(dataDir, "update", "last-result.json"));
      assert.deepEqual([result["version"], result["error"]], ["99.0.0", "The updated server did not start."]);
    });

    await withDir("kou-rollback-", async (dir) => {
      const codeDir = join(dir, "code");
      const dataDir = join(dir, "data");
      mkdirSync(join(codeDir, "releases", "1.0.0"), { recursive: true });
      mkdirSync(join(codeDir, "releases", "99.0.0"), { recursive: true });
      symlinkSync(join("releases", "99.0.0"), join(codeDir, "current"), "dir");
      mkdirSync(join(dataDir, "update"), { recursive: true });
      const pendingFile = join(dataDir, "update", "pending.json");
      const pending = (version: string, previous: string | null) =>
        writeFileSync(pendingFile, JSON.stringify({ kind: "code-volume", version, codeDir, releaseDir: join(codeDir, "releases", version), previous, at: 1 }));
      pending("99.0.0", join("releases", "1.0.0"));
      assert.equal(rollbackPending(dataDir), true);
      assert.equal(readlinkSync(join(codeDir, "current")), join("releases", "1.0.0"));
      assert.deepEqual([existsSync(join(codeDir, "releases", "99.0.0")), existsSync(join(codeDir, "releases", "1.0.0")), existsSync(pendingFile), rollbackPending(dataDir)], [false, true, false, false]);

      // A first update has no previous release: rollback removes the link.
      rmSync(join(codeDir, "current"), { force: true });
      mkdirSync(join(codeDir, "releases", "100.0.0"), { recursive: true });
      symlinkSync(join("releases", "100.0.0"), join(codeDir, "current"), "dir");
      pending("100.0.0", null);
      assert.equal(rollbackPending(dataDir), true);
      assert.deepEqual([existsSync(join(codeDir, "current")), existsSync(join(codeDir, "releases", "100.0.0"))], [false, false]);
      writeFileSync(pendingFile, "not json");
      assert.throws(() => rollbackPending(dataDir), SyntaxError);
      assert.equal(existsSync(pendingFile), true);
    });
  });
});
