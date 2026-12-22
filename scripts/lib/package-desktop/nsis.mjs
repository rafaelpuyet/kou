import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const NSIS_FAST_MARKER = "; KOU_FAST_EXTRACT";

// electron-builder's NSIS target extracts the app with the single-threaded Nsis7z plugin,
// which takes ~80 s on a multi-core machine. Patch its macro to run the bundled multi-threaded
// 7za.exe instead, keeping the same compressed payload and install flow.
function patchNsisExtractor(desktopRoot) {
  const templatePath = join(
    desktopRoot,
    "node_modules",
    "app-builder-lib",
    "templates",
    "nsis",
    "include",
    "extractAppPackage.nsh",
  );
  let text = readFileSync(templatePath, "utf8");
  if (text.includes(NSIS_FAST_MARKER)) return;
  const macroPattern = /!macro extractUsing7za FILE[\s\S]*?!macroend/;
  if (!macroPattern.test(text)) {
    throw new Error("electron-builder NSIS extractor template changed; update the fast extractor patch");
  }
  const fastMacro = [
    `${NSIS_FAST_MARKER}: run the bundled multi-threaded 7za instead of the single-threaded plugin.`,
    "!macro extractUsing7za FILE",
    '  File /oname=$PLUGINSDIR\\7za.exe "${PROJECT_DIR}\\build\\nsis\\7za.exe"',
    '  nsExec::Exec \'"$PLUGINSDIR\\7za.exe" x -y -o"$INSTDIR" "${FILE}"\'',
    "  Pop $R0",
    "  ${If} $R0 != 0",
    '    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)$\\n$R0"',
    "    Quit",
    "  ${EndIf}",
    "  SetOutPath $INSTDIR",
    "!macroend",
  ].join("\n");
  writeFileSync(templatePath, `${text.replace(macroPattern, fastMacro)}\n`, "utf8");
}

const NSIS_SPLASH_MARKER = "; KOU_CUSTOM_SPLASH_V2";

function findCsc() {
  const windir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  for (const framework of ["Framework64", "Framework"]) {
    const candidate = join(windir, "Microsoft.NET", framework, "v4.0.30319", "csc.exe");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("C# compiler (csc.exe) not found; the installer splash needs .NET Framework 4.x");
}

// The visible installer window is a small Perseus splash (C# WinForms) embedded in the NSIS
// installer; the stock NSIS pages are hidden while the normal install section runs.
function compileInstallerSplash(desktopRoot, run) {
  const icon = join(desktopRoot, "resources", "icon.ico");
  const source = join(desktopRoot, "scripts", "installer-splash.cs");
  const output = join(desktopRoot, "build", "nsis", "kou-splash.exe");
  if (!existsSync(icon)) throw new Error(`installer splash icon missing: ${icon}`);
  if (!existsSync(source)) throw new Error(`installer splash source missing: ${source}`);
  mkdirSync(join(desktopRoot, "build", "nsis"), { recursive: true });
  rmSync(output, { force: true });
  run(
    findCsc(),
    [
      "/nologo",
      "/target:winexe",
      "/optimize+",
      "/codepage:65001",
      `/out:${output}`,
      `/win32icon:${icon}`,
      `/resource:${icon},KouIcon.ico`,
      "/r:System.dll",
      "/r:System.Drawing.dll",
      "/r:System.Windows.Forms.dll",
      source,
    ],
    desktopRoot,
    "installer splash compile",
  );
  if (!existsSync(output)) throw new Error("installer splash was not produced");
  console.log(
    `[package] compiled Perseus installer splash (${(statSync(output).size / 1024).toFixed(0)} KB)`,
  );
}

// Keep electron-builder's stock NSIS window out of sight and show only the splash while the
// installer extracts and registers the app. The template is patched idempotently and its
// expected shape is verified so an electron-builder update fails loudly instead of silently
// bringing back the generic UI.
function patchNsisInstallerUi(desktopRoot) {
  const sectionPath = join(
    desktopRoot,
    "node_modules",
    "app-builder-lib",
    "templates",
    "nsis",
    "installSection.nsh",
  );
  let section = readFileSync(sectionPath, "utf8");
  if (section.includes(NSIS_SPLASH_MARKER)) return;
  const blockPattern = /!ifdef ONE_CLICK\n[\s\S]*?  !insertmacro CHECK_APP_RUNNING\n!else/;
  const match = blockPattern.exec(section);
  const wasStock = match !== null && match[0].includes("SpiderBanner::Show");
  const wasOldPatch = match !== null && match[0].includes("; KOU_CUSTOM_SPLASH:");
  if (!match || (!wasStock && !wasOldPatch)) {
    throw new Error("electron-builder NSIS installSection template changed; update the splash UI patch");
  }
  const splashBlock = [
    "!ifdef ONE_CLICK",
    `  ${NSIS_SPLASH_MARKER}: launch the Perseus splash and keep the stock NSIS window hidden.`,
    "  ${IfNot} ${Silent}",
    "    HideWindow",
    '    File /oname=$PLUGINSDIR\\kou-splash.exe "${PROJECT_DIR}\\build\\nsis\\kou-splash.exe"',
    "    System::Call 'kernel32::GetCurrentProcessId() i .r0'",
    '    Exec \'"$PLUGINSDIR\\kou-splash.exe" $0 "${VERSION}"\'',
    '    nsExec::Exec \'"$SYSDIR\\taskkill.exe" /F /T /IM Kou.exe\'',
    "    Pop $R1",
    '    nsExec::Exec \'"$SYSDIR\\taskkill.exe" /F /T /IM KouServer.exe\'',
    "    Pop $R1",
    "  ${EndIf}",
    "  !insertmacro CHECK_APP_RUNNING",
    "!else",
  ].join("\n");
  writeFileSync(sectionPath, section.replace(blockPattern, splashBlock), "utf8");
}

export async function prepareNsisInstaller(desktopRoot, run) {
  const requireFromDesktop = createRequire(join(desktopRoot, "package.json"));
  const { getPath7za } = requireFromDesktop(
    join(desktopRoot, "node_modules", "app-builder-lib", "out", "toolsets", "7zip.js"),
  );
  const sevenZip = await getPath7za();
  if (!existsSync(sevenZip)) throw new Error(`7za executable not found: ${sevenZip}`);
  const toolDir = join(desktopRoot, "build", "nsis");
  mkdirSync(toolDir, { recursive: true });
  cpSync(sevenZip, join(toolDir, "7za.exe"));
  compileInstallerSplash(desktopRoot, run);
  patchNsisExtractor(desktopRoot);
  patchNsisInstallerUi(desktopRoot);
  console.log("[package] using bundled 7za and Perseus splash for the NSIS installer");
}
