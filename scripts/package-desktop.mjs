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
//   resources/server (the server, its libraries, the voice program and the bundled skills).
// The staging folder lives in desktop/build; artifacts go outside the repo.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareNsisInstaller } from "./lib/package-desktop/nsis.mjs";
import { buildPhonon, buildServer } from "./build-native.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const kouRoot = resolve(scriptDir, "..");
const desktopRoot = join(kouRoot, "desktop");
const productPkg = JSON.parse(readFileSync(join(kouRoot, "package.json"), "utf8"));
const version = productPkg.version;
const serverStage = join(desktopRoot, "build", "server");
const builderOut = join(desktopRoot, "dist");
// The Visual C++ runtime is not part of Windows: without it the server would not start.
const CPP_RUNTIME = ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
const SERVER_FILES = ["KouServer.exe", "DirectML.dll", ...CPP_RUNTIME, "kou-phonon.exe", "skills/kou-ops/SKILL.md"];

function parseArgs(argv) {
  const options = { out: null, payloadOut: null, keepStage: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") options.out = argv[++index];
    else if (arg === "--payload-out") options.payloadOut = argv[++index];
    else if (arg === "--keep-stage") options.keepStage = true;
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const outExe = resolve(options.out ?? join(kouRoot, "..", `Kou-Setup-${version}.exe`));
const outPayloadZip = resolve(
  options.payloadOut ?? join(kouRoot, "..", `Kou-${version}-windows-x64-update.zip`),
);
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

let keepStage = options.keepStage;

try {
  console.log(`[package] kou desktop ${version}`);
  for (const [path, label] of [
    [outExe, "installer"],
    [outPayloadZip, "update payload"],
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

  // Server folder copied to resources/server.
  console.log("[package] building and staging server");
  const serverBuild = buildServer();
  rmSync(serverStage, { recursive: true, force: true });
  mkdirSync(serverStage, { recursive: true });
  copyFileSync(join(serverBuild, "kou.exe"), join(serverStage, "KouServer.exe"));
  copyFileSync(join(serverBuild, "DirectML.dll"), join(serverStage, "DirectML.dll"));
  copyFileSync(join(buildPhonon(), "kou-phonon.exe"), join(serverStage, "kou-phonon.exe"));
  const system = join(process.env.SystemRoot || "C:\\Windows", "System32");
  for (const file of CPP_RUNTIME) copyFileSync(join(system, file), join(serverStage, file));
  cpSync(join(kouRoot, "skills"), join(serverStage, "skills"), { recursive: true });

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
    ...SERVER_FILES.map((file) => join(resources, "server", file)),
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
    ...SERVER_FILES.map((file) => `server/${file}`),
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
  if (keepStage) console.log(`[package] staging kept for inspection: ${serverStage}, ${builderOut}`);
}
