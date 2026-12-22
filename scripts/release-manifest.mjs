// Writes kou-update.json for a release: version, optional notes, the minimum Android
// versionCode accepted by the server, and the hashes/sizes of the desktop update payload and
// the server self-update package (plus the dependency lock hash and Node floor it needs).
import { verifyManifestSignature } from "../src/update/signature.ts";
import { verifySignature } from "../desktop/src/main/updater-manifest.ts";
import { lockHash } from "../src/update/lock-hash.ts";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const kouRoot = resolve(scriptDir, "..");
const productPkg = JSON.parse(readFileSync(join(kouRoot, "package.json"), "utf8"));

function parseArgs(argv) {
  const options = { version: productPkg.version, desktop: null, server: null, runtime: null, out: null, notes: null, minAndroid: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--version") options.version = argv[++index];
    else if (arg === "--desktop") options.desktop = argv[++index];
    else if (arg === "--server") options.server = argv[++index];
    else if (arg === "--runtime") options.runtime = argv[++index];
    else if (arg === "--out") options.out = argv[++index];
    else if (arg === "--notes") options.notes = argv[++index];
    else if (arg === "--min-android") options.minAndroid = Number.parseInt(argv[++index], 10);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));

function fail(message) {
  console.error(`[release-manifest] ${message}`);
  process.exit(1);
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function asset(path) {
  if (path === null) fail("an asset path is required");
  const resolved = resolve(path);
  if (!existsSync(resolved)) fail(`asset not found: ${resolved}`);
  return { file: basename(resolved), sha256: sha256File(resolved), size: statSync(resolved).size };
}

function nodeFloor() {
  const range = productPkg.engines?.node;
  if (typeof range !== "string") fail("package.json is missing engines.node");
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(range);
  if (match === null) fail(`cannot read the Node version from engines.node: ${range}`);
  return `${match[1]}.${match[2]}.${match[3] ?? "0"}`;
}

function minAndroidVersionCode() {
  if (Number.isInteger(options.minAndroid)) return options.minAndroid;
  const source = readFileSync(join(kouRoot, "src", "update", "compat.ts"), "utf8");
  const match = /MIN_ANDROID_VERSION_CODE\s*=\s*(\d+)/.exec(source);
  if (match === null) fail("cannot read MIN_ANDROID_VERSION_CODE from src/update/compat.ts");
  return Number.parseInt(match[1], 10);
}

if (!/^\d+\.\d+\.\d+$/.test(options.version)) fail(`invalid version: ${options.version}`);
if (options.desktop === null) fail("--desktop <update payload zip> is required");
if (options.server === null) fail("--server <server tarball> is required");

const server = asset(options.server);
const lockPath = join(kouRoot, "package-lock.json");
if (!existsSync(lockPath)) fail("package-lock.json is missing");
server.depsHash = lockHash(readFileSync(lockPath, "utf8"));
server.node = nodeFloor();

const manifest = {
  version: options.version,
  ...(options.notes !== null && options.notes.trim() !== "" ? { notes: options.notes.trim() } : {}),
  minAndroidVersionCode: minAndroidVersionCode(),
  desktop: asset(options.desktop),
  server,
  ...(options.runtime !== null ? { localRuntime: asset(options.runtime) } : {}),
};

const signingKey = (process.env["KOU_UPDATE_SIGNING_KEY"] ?? "").trim();
if (!signingKey) fail("KOU_UPDATE_SIGNING_KEY is required");
try {
  const key = createPrivateKey({ key: Buffer.from(signingKey, "base64"), format: "der", type: "pkcs8" });
  manifest.signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
} catch {
  fail("invalid KOU_UPDATE_SIGNING_KEY");
}
if (!verifyManifestSignature(manifest) || !verifySignature(manifest)) {
  fail("the manifest signature must be accepted by both server and desktop");
}

const outFile = resolve(options.out ?? join(kouRoot, "..", `kou-update-${options.version}.json`));
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`[release-manifest] wrote ${outFile}`);
console.log(JSON.stringify(manifest, null, 2));
