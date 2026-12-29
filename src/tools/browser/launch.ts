import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { delimiter, join } from "node:path";
import { processEnv } from "../../env.js";

export type BrowserKind = "chrome" | "msedge" | "chromium";

export interface BrowserLaunchOptions {
  args: string[];
  executablePath?: string;
  channel?: string;
  /** CDP endpoint URL: connect to a running browser instead of launching one. */
  cdpEndpoint?: string;
  /** Dedicated persistent profile for the browser kou launches itself. */
  profileDir: string;
}

/** Launch options from env, with Docker-friendly defaults (no sandbox). */
export function browserLaunchOptions(
  env: NodeJS.ProcessEnv = processEnv(),
  dataDir?: string,
): BrowserLaunchOptions {
  const argsEnv = (env["KOU_BROWSER_ARGS"] ?? "").trim();
  const args =
    argsEnv !== ""
      ? argsEnv.split(/\s+/).filter(Boolean)
      : ["--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled"];
  const executablePath = (env["KOU_BROWSER_EXECUTABLE"] ?? "").trim();
  const channel = (env["KOU_BROWSER_CHANNEL"] ?? "").trim();
  const cdpEndpoint = (env["KOU_BROWSER_CDP"] ?? "").trim();
  const profileEnv = (env["KOU_BROWSER_PROFILE_DIR"] ?? "").trim();
  const root = (dataDir ?? env["DATA_DIR"] ?? "data").trim() || "data";
  const profileDir = profileEnv !== "" ? profileEnv : join(root, "browser-profile");
  return {
    args,
    profileDir,
    ...(executablePath !== "" ? { executablePath } : {}),
    ...(channel !== "" ? { channel } : {}),
    ...(cdpEndpoint !== "" ? { cdpEndpoint } : {}),
  };
}

/** Process args for the managed Chromium instance; audio stays muted even with extra args. */
export function browserLaunchArgs(port: number, profileDir: string, extraArgs: string[]): string[] {
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1366,768",
    "--headless=new",
    "--mute-audio",
    // Going back would bring a filled document back to life, with its values and past scripts.
    "--disable-back-forward-cache",
    ...extraArgs,
  ];
  if (!args.some((arg) => arg.includes("--disable-blink-features"))) {
    args.push("--disable-blink-features=AutomationControlled");
  }
  return args;
}

function userAgentOs(platform: NodeJS.Platform): string {
  return platform === "win32"
    ? "Windows NT 10.0; Win64; x64"
    : platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : "X11; Linux x86_64";
}

function browserMajor(version: string): string {
  const raw = version.trim();
  return raw === "" ? "130" : (raw.split(".")[0] ?? "130");
}

/** Regular Chrome user agent for the running build; headless Chromium says HeadlessChrome. */
export function chromeUserAgent(version: string, platform: NodeJS.Platform = process.platform): string {
  return `Mozilla/5.0 (${userAgentOs(platform)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browserMajor(version)}.0.0.0 Safari/537.36`;
}

/** User agent matching the real installed browser, including Edge's `Edg/` token. */
export function browserUserAgent(
  kind: BrowserKind,
  version: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const base = chromeUserAgent(version, platform);
  return kind === "msedge" ? `${base} Edg/${browserMajor(version)}.0.0.0` : base;
}

export interface UserAgentMetadata {
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
}

/**
 * Platform client hints to pair with the overridden user agent. Brand lists are left unset
 * so the browser keeps its native ones, including the real full versions and the bundled
 * Chromium's own brand set.
 */
export function browserUserAgentMetadata(platform: NodeJS.Platform = process.platform): UserAgentMetadata {
  return {
    platform: platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux",
    platformVersion: platform === "win32" ? "10.0.0" : platform === "darwin" ? "14.0.0" : "5.0.0",
    architecture: process.arch === "arm64" ? "arm" : "x86",
    model: "",
    mobile: false,
    bitness: process.arch === "ia32" ? "32" : "64",
    wow64: false,
  };
}

export interface ResolvedBrowser {
  executablePath: string;
  kind: BrowserKind;
}

function kindFromPath(path: string): BrowserKind {
  const lower = path.toLowerCase();
  if (lower.includes("msedge") || lower.includes("microsoft edge") || lower.includes("microsoft/edge")) {
    return "msedge";
  }
  if (lower.includes("google/chrome") || lower.includes("google chrome")) return "chrome";
  return "chromium";
}

function pathBinary(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const raw = env["PATH"] ?? env["Path"] ?? "";
  for (const dir of raw.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, platform === "win32" ? `${name}.exe` : name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function chromeCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env["LOCALAPPDATA"]].filter(
      (root): root is string => typeof root === "string" && root !== "",
    );
    return [
      ...roots.map((root) => join(root, "Google", "Chrome", "Application", "chrome.exe")),
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      join(env["HOME"] ?? "", "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ];
  }
  return ["google-chrome", "google-chrome-stable"]
    .map((name) => pathBinary(name, env, platform))
    .filter((path): path is string => path !== undefined);
}

function edgeCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES(X86)"], env["PROGRAMFILES"], env["LOCALAPPDATA"]].filter(
      (root): root is string => typeof root === "string" && root !== "",
    );
    return [
      ...roots.map((root) => join(root, "Microsoft", "Edge", "Application", "msedge.exe")),
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      join(env["HOME"] ?? "", "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
    ];
  }
  return ["microsoft-edge", "microsoft-edge-stable"]
    .map((name) => pathBinary(name, env, platform))
    .filter((path): path is string => path !== undefined);
}

function firstExisting(paths: string[]): string | undefined {
  return paths.find((candidate) => existsSync(candidate));
}

/** Resolves the browser kou drives: installed Chrome, then Edge, then Patchright's Chromium. */
export function resolveBrowserExecutable(
  opts: Pick<BrowserLaunchOptions, "executablePath" | "channel">,
  bundledPath: string,
  env: NodeJS.ProcessEnv = processEnv(),
  platform: NodeJS.Platform = process.platform,
): ResolvedBrowser {
  if (opts.executablePath !== undefined) {
    if (!existsSync(opts.executablePath)) {
      throw new Error(`browser executable not found: ${opts.executablePath}`);
    }
    return { executablePath: opts.executablePath, kind: kindFromPath(opts.executablePath) };
  }
  const channel = opts.channel?.trim().toLowerCase() ?? "";
  if (channel === "chrome") {
    const path = firstExisting(chromeCandidates(env, platform));
    if (path === undefined) {
      throw new Error("Google Chrome not found; install it or set KOU_BROWSER_EXECUTABLE");
    }
    return { executablePath: path, kind: "chrome" };
  }
  if (channel === "msedge" || channel === "edge") {
    const path = firstExisting(edgeCandidates(env, platform));
    if (path === undefined) {
      throw new Error("Microsoft Edge not found; install it or set KOU_BROWSER_EXECUTABLE");
    }
    return { executablePath: path, kind: "msedge" };
  }
  if (channel === "chromium") {
    if (!existsSync(bundledPath)) {
      throw new Error("Patchright Chromium not found; run npx patchright install chromium");
    }
    return { executablePath: bundledPath, kind: "chromium" };
  }
  if (channel !== "") throw new Error(`unsupported browser channel: ${opts.channel ?? channel}`);
  const installedChrome = firstExisting(chromeCandidates(env, platform));
  if (installedChrome !== undefined) return { executablePath: installedChrome, kind: "chrome" };
  const installedEdge = firstExisting(edgeCandidates(env, platform));
  if (installedEdge !== undefined) return { executablePath: installedEdge, kind: "msedge" };
  if (existsSync(bundledPath)) return { executablePath: bundledPath, kind: "chromium" };
  throw new Error("no browser found; install Chrome or Edge, or run npx patchright install chromium");
}

export async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

export async function waitForCdp(endpoint: string, child: ChildProcess, timeoutMs = 20_000): Promise<void> {
  let exit: string | undefined;
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    exit = `code ${code ?? "null"}, signal ${signal ?? "null"}`;
  };
  child.once("exit", onExit);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (exit !== undefined) throw new Error(`browser exited before CDP was ready (${exit})`);
      try {
        const res = await fetch(`${endpoint}/json/version`);
        if (res.ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((done) => setTimeout(done, 200));
    }
    throw new Error(`browser did not expose CDP at ${endpoint}`);
  } finally {
    child.off("exit", onExit);
  }
}

export function stopProcessTree(child: ChildProcess | undefined): void {
  if (child === undefined || child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    killer.once("error", () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill();
  }
}
