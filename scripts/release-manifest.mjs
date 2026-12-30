// Writes kou-update.json for a release: version, optional notes, the minimum Android
// versionCode accepted by the server, and the hashes/sizes of the desktop update payload and
// the server self-update package.
import { UPDATE_PUBLIC_KEY, verifySignature } from "../desktop/src/main/updater-manifest.ts";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const kouRoot = resolve(scriptDir, "..");
const productPkg = JSON.parse(readFileSync(join(kouRoot, "package.json"), "utf8"));

function parseArgs(argv) {
  const options = { version: productPkg.version, desktop: null, server: null, out: null, notes: null, minAndroid: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--version") options.version = argv[++index];
    else if (arg === "--desktop") options.desktop = argv[++index];
    else if (arg === "--server") options.server = argv[++index];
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

function minAndroidVersionCode() {
  if (Number.isInteger(options.minAndroid)) return options.minAndroid;
  const source = readFileSync(join(kouRoot, "src", "update", "mod.rs"), "utf8");
  const match = /MIN_ANDROID_VERSION_CODE: i64 = (\d+)/.exec(source);
  if (match === null) fail("cannot read MIN_ANDROID_VERSION_CODE from src/update/mod.rs");
  return Number.parseInt(match[1], 10);
}

if (!/^\d+\.\d+\.\d+$/.test(options.version)) fail(`invalid version: ${options.version}`);
if (options.desktop === null) fail("--desktop <update payload zip> is required");
if (options.server === null) fail("--server <server tarball> is required");

const signatureSource = readFileSync(join(kouRoot, "src", "update", "signature.rs"), "utf8");
if (!signatureSource.includes(`"${UPDATE_PUBLIC_KEY}"`)) fail("server and desktop embed different update keys");

const manifest = {
  version: options.version,
  ...(options.notes !== null && options.notes.trim() !== "" ? { notes: options.notes.trim() } : {}),
  minAndroidVersionCode: minAndroidVersionCode(),
  desktop: asset(options.desktop),
  server: asset(options.server),
};

const signingKey = (process.env["KOU_UPDATE_SIGNING_KEY"] ?? "").trim();
if (!signingKey) fail("KOU_UPDATE_SIGNING_KEY is required");
try {
  const key = createPrivateKey({ key: Buffer.from(signingKey, "base64"), format: "der", type: "pkcs8" });
  manifest.signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
} catch {
  fail("invalid KOU_UPDATE_SIGNING_KEY");
}
if (!verifySignature(manifest)) {
  fail("the manifest signature must match the embedded update key");
}

const outFile = resolve(options.out ?? join(kouRoot, "..", `kou-update-${options.version}.json`));
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`[release-manifest] wrote ${outFile}`);
console.log(JSON.stringify(manifest, null, 2));
