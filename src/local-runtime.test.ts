// On-demand local model runtime: signed manifest, verified archive, extracted runtime and
// fallback import when the packaged server no longer bundles the model packages.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { withDir } from "./testing/toolkit.js";
import { ensureLocalRuntime, loadLocalRuntimeModule } from "./local-runtime.js";

const FEED = "https://feed.test/kou-update.json";
const RUNTIME_FILE = "kou-local-runtime-0.1.0-windows-x64.tar.gz";
const PACKAGE_FILES: Record<string, string[]> = {
  "@huggingface/transformers": ["package.json", "dist/transformers.node.mjs"],
  "@huggingface/transformers/node_modules/onnxruntime-node": [
    "package.json",
    "bin/napi-v3/win32/x64/onnxruntime_binding.node",
    "bin/napi-v3/win32/x64/onnxruntime.dll",
  ],
  "onnxruntime-node": [
    "package.json",
    "bin/napi-v6/win32/x64/onnxruntime_binding.node",
    "bin/napi-v6/win32/x64/onnxruntime.dll",
  ],
  "@ricky0123/vad-node": ["package.json"],
};
const REQUIRED_FILES = Object.entries(PACKAGE_FILES).flatMap(([dir, files]) =>
  files.map((file) => `${dir}/${file}`),
);

function writeFilesUnder(root: string, files: string[]): void {
  for (const file of files) {
    const target = join(root, ...file.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.endsWith(".json") ? "{}\n" : "");
  }
}

function testKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicDer = publicKey.export({ type: "spki", format: "der" });
  return { privateKey, publicKey: publicDer.subarray(publicDer.length - 32).toString("base64") };
}

function signedManifest(asset: { file: string; sha256: string; size: number }, privateKey: KeyObject) {
  const unsigned = { version: "0.1.0", localRuntime: asset };
  const signature = sign(null, Buffer.from(JSON.stringify(unsigned)), privateKey).toString("base64");
  return { ...unsigned, signature };
}

function writeRuntimeFiles(dir: string): void {
  for (const [packageDir, files] of Object.entries(PACKAGE_FILES)) {
    writeFilesUnder(join(dir, "node_modules", ...packageDir.split("/")), files);
  }
  const pkg = join(dir, "node_modules", "kou-runtime-test-pkg");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), '{"name":"kou-runtime-test-pkg","main":"index.js"}\n');
  writeFileSync(join(pkg, "index.js"), "exports.answer = 42;\n");
}

function writeRuntimePackagesManifest(dir: string, tamperDir?: string): string {
  const path = join(dir, "runtime-packages.json");
  const packages = Object.keys(PACKAGE_FILES).map((pkgDir, index) => {
    const bytes = Buffer.from(`package:${pkgDir}`);
    const digest = createHash("sha512").update(bytes).digest("base64");
    return {
      dir: pkgDir,
      resolved: `https://registry.test/${index}.tgz`,
      integrity: `sha512-${pkgDir === tamperDir ? "0".repeat(86) : digest}`,
    };
  });
  writeFileSync(path, JSON.stringify({ packages }));
  return path;
}

function packagesFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === FEED) return new Response("not found", { status: 404 });
    const match = /^https:\/\/registry\.test\/(\d+)\.tgz$/.exec(url);
    if (match === null) return new Response("not found", { status: 404 });
    const pkgDir = Object.keys(PACKAGE_FILES)[Number(match[1])];
    if (pkgDir === undefined) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(Buffer.from(`package:${pkgDir}`)), { status: 200 });
  }) as typeof fetch;
}

function packagesExtract(archive: string, dest: string): void {
  const content = readFileSync(archive, "utf8");
  const pkgDir = content.slice("package:".length);
  const files = PACKAGE_FILES[pkgDir];
  assert.ok(files !== undefined, `unknown test package ${pkgDir}`);
  writeFilesUnder(join(dest, "package"), files);
}

function runtimeFeed(bytes: Buffer, manifest: unknown): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === FEED) {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === `https://feed.test/${RUNTIME_FILE}`) {
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { "content-length": String(bytes.length) },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("local model runtime", () => {
  it("downloads, verifies and extracts the signed runtime, then imports the package from it", async () => {
    await withDir("kou-local-runtime-", async (dir) => {
      const dataDir = join(dir, "data");
      const bytes = Buffer.from("signed runtime archive bytes");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const key = testKey();
      const manifest = signedManifest({ file: RUNTIME_FILE, sha256, size: bytes.length }, key.privateKey);
      const opts = {
        dataDir,
        feedUrl: FEED,
        updatePublicKey: key.publicKey,
        fetchImpl: runtimeFeed(bytes, manifest),
        extract: (archive: string, dest: string) => {
          assert.ok(readFileSync(archive).equals(bytes));
          writeRuntimeFiles(dest);
        },
        platform: "win32" as const,
        arch: "x64",
      };
      const root = await ensureLocalRuntime(opts);
      assert.ok(root.startsWith(join(dataDir, "runtime")));
      assert.ok(existsSync(join(dataDir, "runtime", "current.json")));
      const mod = await loadLocalRuntimeModule<{ answer: number }>("kou-runtime-test-pkg", opts);
      assert.equal(mod.answer, 42);
    });
  });

  it("installs the runtime from npm when the release feed is unavailable and reuses it", async () => {
    await withDir("kou-local-runtime-npm-", async (dir) => {
      const dataDir = join(dir, "data");
      const manifestPath = writeRuntimePackagesManifest(dir);
      const opts = {
        dataDir,
        feedUrl: FEED,
        runtimeManifestPath: manifestPath,
        fetchImpl: packagesFetch(),
        extract: packagesExtract,
        platform: "win32" as const,
        arch: "x64",
      };
      const root = await ensureLocalRuntime(opts);
      assert.ok(root.startsWith(join(dataDir, "runtime")));
      for (const relative of REQUIRED_FILES) {
        assert.ok(existsSync(join(root, "node_modules", ...relative.split("/"))), relative);
      }
      assert.ok(existsSync(join(dataDir, "runtime", "current.json")));
      let fetched = 0;
      const countedFetch = ((input: string | URL | Request, init?: RequestInit) => {
        fetched += 1;
        return packagesFetch()(input, init);
      }) as typeof fetch;
      assert.equal(await ensureLocalRuntime({ ...opts, fetchImpl: countedFetch }), root);
      assert.equal(fetched, 0);
    });
  });

  it("reuses the installed runtime after an app update or a lost pointer without network access", async () => {
    await withDir("kou-local-runtime-reuse-", async (dir) => {
      const dataDir = join(dir, "data");
      const manifestPath = writeRuntimePackagesManifest(dir);
      const opts = {
        dataDir,
        feedUrl: FEED,
        runtimeManifestPath: manifestPath,
        fetchImpl: packagesFetch(),
        extract: packagesExtract,
        platform: "win32" as const,
        arch: "x64",
      };
      const root = await ensureLocalRuntime(opts);
      let fetched = 0;
      const offlineFetch = (async () => {
        fetched += 1;
        throw new Error("network must not be used");
      }) as typeof fetch;
      const pointerFile = join(dataDir, "runtime", "current.json");
      const pointer = JSON.parse(readFileSync(pointerFile, "utf8")) as Record<string, unknown>;
      writeFileSync(pointerFile, JSON.stringify({ ...pointer, productVersion: "0.0.1" }));
      assert.equal(await ensureLocalRuntime({ ...opts, fetchImpl: offlineFetch }), root);
      rmSync(pointerFile, { force: true });
      assert.equal(await ensureLocalRuntime({ ...opts, fetchImpl: offlineFetch }), root);
      assert.equal(fetched, 0);
      assert.ok(existsSync(pointerFile));
    });
  });

  it("rejects an npm runtime package whose integrity does not match", async () => {
    await withDir("kou-local-runtime-npm-bad-", async (dir) => {
      const dataDir = join(dir, "data");
      const manifestPath = writeRuntimePackagesManifest(dir, "@ricky0123/vad-node");
      await assert.rejects(
        ensureLocalRuntime({
          dataDir,
          feedUrl: FEED,
          runtimeManifestPath: manifestPath,
          fetchImpl: packagesFetch(),
          extract: packagesExtract,
          platform: "win32",
          arch: "x64",
        }),
        /failed verification/,
      );
      assert.equal(existsSync(join(dataDir, "runtime", "current.json")), false);
    });
  });

  it("rejects an unsigned or tampered runtime and leaves no active runtime behind", async () => {
    await withDir("kou-local-runtime-bad-", async (dir) => {
      const dataDir = join(dir, "data");
      const bytes = Buffer.from("tampered runtime archive bytes");
      const key = testKey();
      const manifest = signedManifest(
        { file: RUNTIME_FILE, sha256: "0".repeat(64), size: bytes.length },
        key.privateKey,
      );
      await assert.rejects(
        ensureLocalRuntime({
          dataDir,
          feedUrl: FEED,
          updatePublicKey: key.publicKey,
          fetchImpl: runtimeFeed(bytes, manifest),
          extract: () => undefined,
          platform: "win32",
          arch: "x64",
        }),
        /failed verification/,
      );
      assert.equal(existsSync(join(dataDir, "runtime", "current.json")), false);

      const tampered = { ...manifest, version: "0.1.1" };
      await assert.rejects(
        ensureLocalRuntime({
          dataDir,
          feedUrl: FEED,
          updatePublicKey: key.publicKey,
          fetchImpl: runtimeFeed(bytes, tampered),
          extract: () => undefined,
          platform: "win32",
          arch: "x64",
        }),
        /signature is invalid/,
      );
    });
  });
});
