// Builds the server self-update package: kou-server-<version>.tar.gz.
// Layout inside the tarball (what src/update/server-install.ts verifies and swaps):
//   src/{index.ts,cli.ts,bin/linux-<arch>/{kou,libonnxruntime.so}}, packages/protocol/{package.json,dist/**},
//   package.json, package-lock.json.
// Assets that stay in the installation (skills, providers.json) are not carried: the
// server keeps running from the same base folder with the new code.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchOnnxRuntime } from "./onnxruntime.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const kouRoot = resolve(scriptDir, "..");
const productPkg = JSON.parse(readFileSync(join(kouRoot, "package.json"), "utf8"));
const version = productPkg.version;

function parseArgs(argv) {
  const options = { out: null, bin: null, keepStage: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") options.out = argv[++index];
    else if (arg === "--bin") options.bin = argv[++index];
    else if (arg === "--keep-stage") options.keepStage = true;
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const outFile = resolve(options.out ?? join(kouRoot, "..", `kou-server-${version}.tar.gz`));
// Folder with the native servers, named kou-linux-<arch> as Node names the architectures.
if (options.bin === null) throw new Error("--bin <folder with kou-linux-x64 and kou-linux-arm64> is required");
const ARCHS = ["x64", "arm64"];
const REQUIRED = [
  "src/index.ts",
  "src/cli.ts",
  ...ARCHS.flatMap((arch) => ["kou", "libonnxruntime.so"].map((file) => `src/bin/linux-${arch}/${file}`)),
  "packages/protocol/package.json",
  "packages/protocol/dist/index.js",
  "package.json",
  "package-lock.json",
];
let keepStage = options.keepStage;
const workRoot = mkdtempSync(join(tmpdir(), "kou-server-pack-"));
const stage = join(workRoot, "stage");

function run(command, args, cwd, label) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw new Error(`${label} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}`);
  }
}

try {
  console.log(`[package-server] kou server ${version}`);
  if (outFile.startsWith(kouRoot)) {
    throw new Error(`Output tarball must stay outside the repo: ${outFile}`);
  }

  console.log("[package-server] building protocol");
  run(
    process.execPath,
    [join(kouRoot, "node_modules", "typescript", "bin", "tsc"), "-p", join(kouRoot, "packages", "protocol", "tsconfig.json")],
    kouRoot,
    "protocol build",
  );

  console.log("[package-server] staging server package");
  mkdirSync(join(stage, "src"), { recursive: true });
  for (const file of ["index.ts", "cli.ts"]) cpSync(join(kouRoot, "src", file), join(stage, "src", file));
  for (const arch of ARCHS) {
    const folder = join(stage, "src", "bin", `linux-${arch}`);
    await fetchOnnxRuntime(folder, arch);
    cpSync(resolve(options.bin, `kou-linux-${arch}`), join(folder, "kou"));
  }
  mkdirSync(join(stage, "packages", "protocol"), { recursive: true });
  cpSync(
    join(kouRoot, "packages", "protocol", "package.json"),
    join(stage, "packages", "protocol", "package.json"),
  );
  cpSync(
    join(kouRoot, "packages", "protocol", "dist"),
    join(stage, "packages", "protocol", "dist"),
    { recursive: true },
  );
  for (const file of ["package.json", "package-lock.json"]) {
    cpSync(join(kouRoot, file), join(stage, file));
  }

  for (const required of REQUIRED) {
    if (!existsSync(join(stage, required))) throw new Error(`staged file missing: ${required}`);
  }

  console.log("[package-server] creating tarball");
  mkdirSync(dirname(outFile), { recursive: true });
  rmSync(outFile, { force: true });
  const bundledTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const tarCommand = process.platform === "win32" && existsSync(bundledTar) ? bundledTar : "tar";
  run(
    tarCommand,
    ["-czf", outFile, "-C", stage, "src", "packages", "package.json", "package-lock.json"],
    kouRoot,
    "tar",
  );
  if (!existsSync(outFile)) throw new Error("tarball was not produced");

  const list = spawnSync(tarCommand, ["-tzf", outFile], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (list.status !== 0) throw new Error("could not list the tarball");
  const names = list.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((name) => name.replace(/^\.\//, "").replace(/\/$/, ""));
  for (const required of REQUIRED) {
    if (!names.includes(required)) throw new Error(`tarball entry missing: ${required}`);
  }

  const bytes = readFileSync(outFile);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const sizeMb = (statSync(outFile).size / (1024 * 1024)).toFixed(1);
  console.log(
    `[package-server] created ${outFile} (${sizeMb} MB, ${names.length} entries, sha256 ${hash})`,
  );
} catch (error) {
  keepStage = true;
  console.error(`[package-server] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (keepStage) {
    console.log(`[package-server] staging kept for inspection: ${stage}`);
  } else {
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
