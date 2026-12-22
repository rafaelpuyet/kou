// Builds the Windows desktop installer: Kou-Setup-<version>.exe (per-user).
// electron-builder builds the NSIS installer; package-desktop.mjs patches its NSIS templates
// to hide the stock pages and run the custom Perseus splash (desktop/scripts/installer-splash.cs,
// compiled with the stock .NET Framework csc.exe) alongside the fast bundled 7za extraction.
// Silent runs (/S) skip the splash.
// Also writes the in-app update payload: Kou-<version>-windows-x64-update.zip with only
// app/ and server/ (the folders DesktopUpdater swaps inside resources/).
// Layout of the installed app:
//   Kou.exe, Electron runtime files, resources/app (built desktop bundle),
//   resources/tray.ico, resources/icon.ico, resources/tray/*,
//   resources/server (compiled harness + node.exe as KouServer.exe).
// The staging folder lives in desktop/build; artifacts go outside the repo.
import { spawnSync } from "node:child_process";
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
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareNsisInstaller } from "./lib/package-desktop/nsis.mjs";
import {
  pruneRuntimeStage,
  pruneServerStage,
  RUNTIME_REQUIRED,
  splitRuntimeStage,
  writeRuntimePackagesManifest,
} from "./lib/package-desktop/runtime.mjs";
import { copyDir, writeJson } from "./lib/package-desktop/util.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const kouRoot = resolve(scriptDir, "..");
const desktopRoot = join(kouRoot, "desktop");
const productPkg = JSON.parse(readFileSync(join(kouRoot, "package.json"), "utf8"));
const version = productPkg.version;
const serverStage = join(desktopRoot, "build", "server");
const builderOut = join(desktopRoot, "dist");

function parseArgs(argv) {
  const options = { out: null, payloadOut: null, runtimeOut: null, node: process.execPath, keepStage: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") options.out = argv[++index];
    else if (arg === "--payload-out") options.payloadOut = argv[++index];
    else if (arg === "--runtime-out") options.runtimeOut = argv[++index];
    else if (arg === "--node") options.node = argv[++index];
    else if (arg === "--keep-stage") options.keepStage = true;
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const outExe = resolve(options.out ?? join(kouRoot, "..", `Kou-Setup-${version}.exe`));
const outPayloadZip = resolve(
  options.payloadOut ?? join(kouRoot, "..", `Kou-${version}-windows-x64-update.zip`),
);
const outRuntime = resolve(
  options.runtimeOut ?? join(kouRoot, "..", `kou-local-runtime-${version}-windows-x64.tar.gz`),
);
const nodeExe = resolve(options.node);
if (!existsSync(nodeExe)) {
  throw new Error(`node.exe not found: ${nodeExe}`);
}
const bundledTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
const tarCommand = process.platform === "win32" && existsSync(bundledTar) ? bundledTar : "tar";

function run(command, args, cwd, label) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw new Error(`${label} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}`);
  }
}

function runNpm(args, cwd) {
  const line = `npm ${args.join(" ")}`;
  if (process.platform === "win32") {
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], {
      cwd,
      stdio: "inherit",
    });
  }
  return spawnSync("npm", args, { cwd, stdio: "inherit" });
}

function listTar(tarPath) {
  const list = spawnSync(tarCommand, ["-tzf", tarPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (list.status !== 0) throw new Error(`could not list archive: ${tarPath}`);
  return list.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((name) => name.replace(/^\.\//, "").replace(/\/$/, ""));
}

function createRuntimeArchive(runtimeRoot) {
  console.log("[package] creating local model runtime archive");
  mkdirSync(dirname(outRuntime), { recursive: true });
  rmSync(outRuntime, { force: true });
  run(tarCommand, ["-czf", outRuntime, "-C", runtimeRoot, "node_modules"], kouRoot, "local runtime archive");
  const names = new Set(listTar(outRuntime));
  for (const required of RUNTIME_REQUIRED) {
    if (!names.has(required)) throw new Error(`local runtime archive is missing: ${required}`);
  }
  const mb = (statSync(outRuntime).size / (1024 * 1024)).toFixed(1);
  console.log(`[package] created ${outRuntime} (${mb} MB)`);
}

const workRoot = mkdtempSync(join(tmpdir(), "kou-desktop-pack-"));
let keepStage = options.keepStage;

try {
  console.log(`[package] kou desktop ${version}`);
  for (const [path, label] of [
    [outExe, "installer"],
    [outPayloadZip, "update payload"],
    [outRuntime, "local runtime"],
  ]) {
    const inside = relative(kouRoot, path);
    if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
      throw new Error(`${label} must stay outside the repo: ${path}`);
    }
  }

  console.log("[package] building protocol and desktop bundle");
  for (const [args, label] of [
    [["run", "build", "-w", "@kou/protocol"], "protocol build"],
    [["run", "build"], "desktop build"],
  ]) {
    const result = runNpm(args, label === "desktop build" ? desktopRoot : kouRoot);
    if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}`);
  }
  for (const file of ["index.js", "runtime.js"]) {
    if (!existsSync(join(desktopRoot, "out", "main", file))) {
      throw new Error(`desktop build did not produce out/main/${file}`);
    }
  }

  // Server folder copied to resources/server: compiled harness + production dependencies.
  console.log("[package] staging server");
  rmSync(serverStage, { recursive: true, force: true });
  mkdirSync(join(serverStage, "dist"), { recursive: true });
  for (const file of ["package.json", "package-lock.json", "providers.json"]) {
    cpSync(join(kouRoot, file), join(serverStage, file));
  }
  copyDir(join(kouRoot, "skills"), join(serverStage, "skills"));
  mkdirSync(join(serverStage, "packages", "protocol"), { recursive: true });
  cpSync(
    join(kouRoot, "packages", "protocol", "package.json"),
    join(serverStage, "packages", "protocol", "package.json"),
  );
  copyDir(join(kouRoot, "packages", "protocol", "dist"), join(serverStage, "packages", "protocol", "dist"));

  const tsPath = (value) => join(value).replace(/\\/g, "/");
  const tsconfigPath = join(workRoot, "tsconfig.server.json");
  writeJson(tsconfigPath, {
    extends: tsPath(join(kouRoot, "tsconfig.json")),
    compilerOptions: {
      rootDir: tsPath(join(kouRoot, "src")),
      outDir: tsPath(join(serverStage, "dist")),
      typeRoots: [tsPath(join(kouRoot, "node_modules", "@types"))],
      noEmit: false,
    },
    include: [tsPath(join(kouRoot, "src", "**", "*.ts"))],
    exclude: [
      tsPath(join(kouRoot, "src", "**", "*.test.ts")),
      tsPath(join(kouRoot, "src", "testing", "**")),
    ],
  });
  run(
    process.execPath,
    [join(kouRoot, "node_modules", "typescript", "bin", "tsc"), "-p", tsconfigPath],
    kouRoot,
    "server compilation",
  );
  if (!existsSync(join(serverStage, "dist", "index.js"))) {
    throw new Error("server compilation did not produce dist/index.js");
  }

  console.log("[package] installing server production dependencies");
  const npmArgs = ["ci", "--omit=dev", "--ignore-scripts", "--offline", "--no-audit", "--no-fund"];
  let install = runNpm(npmArgs, serverStage);
  if (install.status !== 0) {
    console.log("[package] offline install failed, retrying with --prefer-offline");
    install = runNpm(
      ["ci", "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"],
      serverStage,
    );
  }
  if (install.status !== 0) throw new Error(`npm ci failed with exit code ${install.status ?? "unknown"}`);
  if (!existsSync(join(serverStage, "node_modules", "@kou", "protocol", "dist", "index.js"))) {
    throw new Error("server node_modules is missing the @kou/protocol workspace link");
  }
  if (existsSync(join(serverStage, "node_modules", ".bin"))) {
    rmSync(join(serverStage, "node_modules", ".bin"), { recursive: true, force: true });
  }

  console.log("[package] splitting local model runtime out of the desktop installer");
  const runtimeRoot = join(workRoot, "runtime");
  const runtimePackages = splitRuntimeStage(join(serverStage, "node_modules"), runtimeRoot);
  pruneRuntimeStage(runtimeRoot);
  createRuntimeArchive(runtimeRoot);
  writeRuntimePackagesManifest(serverStage, runtimePackages);
  console.log("[package] pruning server dependencies for Windows x64");
  pruneServerStage(serverStage);
  cpSync(nodeExe, join(serverStage, "KouServer.exe"));
  run(process.execPath, [join(scriptDir, "build-phonon.mjs")], kouRoot, "resident voice build");
  cpSync(join(kouRoot, "native/phonon/target/release/kou-phonon.exe"), join(serverStage, "kou-phonon.exe"));

  await prepareNsisInstaller(desktopRoot, run);
  console.log("[package] building Windows installer with electron-builder");
  rmSync(builderOut, { recursive: true, force: true });
  run(
    process.execPath,
    [
      join(desktopRoot, "node_modules", "electron-builder", "cli.js"),
      "--win",
      "nsis",
      "--x64",
      "--publish",
      "never",
    ],
    desktopRoot,
    "electron-builder",
  );

  const unpacked = join(builderOut, "win-unpacked");
  const resources = join(unpacked, "resources");
  const builtInstaller = join(builderOut, `Kou-Setup-${version}.exe`);
  for (const required of [
    join(unpacked, "Kou.exe"),
    join(resources, "app", "package.json"),
    join(resources, "app", "out", "main", "index.js"),
    join(resources, "app", "out", "preload", "index.cjs"),
    join(resources, "app", "out", "renderer", "index.html"),
    join(resources, "server", "KouServer.exe"),
    join(resources, "server", "kou-phonon.exe"),
    join(resources, "server", "dist", "index.js"),
    join(resources, "server", "runtime-packages.json"),
    join(resources, "server", "node_modules", "@kou", "protocol", "dist", "index.js"),
    join(resources, "tray.ico"),
    join(resources, "icon.ico"),
    join(resources, "tray", "perseus.ico"),
    builtInstaller,
  ]) {
    if (!existsSync(required)) throw new Error(`packaged file missing: ${required}`);
  }

  // Update payload: only app/ and server/, the folders the desktop updater swaps in place.
  console.log("[package] creating update payload zip");
  mkdirSync(dirname(outPayloadZip), { recursive: true });
  rmSync(outPayloadZip, { force: true });
  const zipEntries = (sourceDir, names, zipPath) => {
    let zip = spawnSync(tarCommand, ["-a", "-c", "-f", zipPath, "-C", sourceDir, ...names], {
      stdio: "inherit",
    });
    if (zip.status !== 0 && process.platform === "win32") {
      console.log("[package] tar.exe zip failed, falling back to Compress-Archive");
      const paths = names.map((name) => `'${join(sourceDir, name)}'`).join(",");
      const ps = `Compress-Archive -Path ${paths} -DestinationPath '${zipPath}' -CompressionLevel Optimal`;
      zip = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "inherit" });
      if (zip.status !== 0) throw new Error("could not create the zip archive");
    }
    if (zip.status !== 0) throw new Error("could not create the zip archive");
    if (!existsSync(zipPath)) throw new Error("zip archive was not produced");
  };
  zipEntries(resources, ["app", "server"], outPayloadZip);
  const list = spawnSync(tarCommand, ["-tf", outPayloadZip], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (list.status !== 0) throw new Error("could not list the update payload zip");
  const payloadNames = list.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((name) => name.replace(/^\.\//, ""));
  const payloadBad = payloadNames.filter((name) => /(^|\/)(install\.log|.*\.tmp|.*\.log)$/i.test(name));
  if (payloadBad.length > 0) {
    throw new Error(`update payload contains disallowed files: ${payloadBad.slice(0, 5).join(", ")}`);
  }
  for (const required of [
    "app/package.json",
    "app/out/main/index.js",
    "app/out/main/runtime.js",
    "app/out/preload/index.cjs",
    "app/out/renderer/index.html",
    "server/KouServer.exe",
    "server/kou-phonon.exe",
    "server/dist/index.js",
    "server/runtime-packages.json",
    "server/package.json",
    "server/node_modules/@kou/protocol/dist/index.js",
  ]) {
    if (!payloadNames.includes(required)) throw new Error(`update payload entry missing: ${required}`);
  }

  console.log("[package] copying installer");
  mkdirSync(dirname(outExe), { recursive: true });
  rmSync(outExe, { force: true });
  cpSync(builtInstaller, outExe);

  const installerMb = (statSync(outExe).size / (1024 * 1024)).toFixed(1);
  const payloadMb = (statSync(outPayloadZip).size / (1024 * 1024)).toFixed(1);
  console.log(`[package] created ${outExe} (${installerMb} MB)`);
  console.log(
    `[package] created ${outPayloadZip} (${payloadMb} MB, ${payloadNames.length} entries)`,
  );
  if (!keepStage) rmSync(serverStage, { recursive: true, force: true });
} catch (error) {
  keepStage = true;
  console.error(`[package] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (keepStage) {
    console.log(`[package] staging kept for inspection: ${serverStage}, ${builderOut}`);
  } else {
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
