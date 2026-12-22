import { spawn, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { HostStatus } from "../shared/types";
import { POLL_STEP_MS, WAIT_FOR_HEALTH_MS } from "./host-config";
import { ensureServerConfig } from "./default-config";
import type { HostRuntime } from "./host-runtime";

export async function hostStart(host: HostRuntime): Promise<HostStatus> {
  if (!host.enabled) return host.status();
  if (host.state === "starting" || host.state === "running") return host.status();
  const pending = host.starting;
  if (pending) {
    await pending;
    return host.status();
  }
  host.supervisor = { failures: 0, attempt: 0, restarts: 0 };
  host.cancelRestart();
  const run = host.launch(true).finally(() => {
    host.starting = null;
  });
  host.starting = run;
  await run;
  return host.status();
}

export async function hostLaunch(host: HostRuntime, manual: boolean): Promise<void> {
  if (!host.enabled) return;
  const token = ++host.run;
  host.cancelRestart();
  host.stopMonitor();
  host.lastLines = [];
  host.supervised = false;
  const dir = host.findServerDir();
  if (host.packaged && dir !== null) ensureServerConfig(dirname(host.dataDir(dir)));
  const launch = host.resolveLaunch(dir);
  if (!launch) {
    host.setState("unavailable", "server-not-found");
    return;
  }
  host.serverDir = launch.cwd;
  host.setState("starting", null);

  if (await host.healthy()) {
    if (token !== host.run) return;
    host.releaseOwnership();
    host.startedAt = null;
    host.readFiles();
    if (token !== host.run) return;
    host.beginMonitor(token);
    host.setState("running", null);
    return;
  }

  let child: ChildProcess;
  try {
    child = spawn(launch.executable, launch.args, {
      cwd: launch.cwd,
      env: host.childEnvironment(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    if (token !== host.run) return;
    host.failStartup(manual, "spawn-failed");
    return;
  }
  child.once("error", () => {
    if (token !== host.run || host.child !== child) return;
    host.releaseOwnership();
    host.supervised = false;
    host.stopMonitor();
    host.cancelRestart();
    if (!host.enabled) return;
    host.run += 1;
    host.failStartup(manual, "spawn-failed");
  });
  if (token !== host.run) {
    await host.killTree(child);
    return;
  }
  host.child = child;
  host.ownsProcess = true;
  host.startedAt = Date.now();
  const buffers = { stdout: "", stderr: "" };
  const consume = (chunk: Buffer, stream: "stdout" | "stderr") => {
    const combined = buffers[stream] + chunk.toString("utf8");
    const lines = combined.split(/\r?\n/);
    buffers[stream] = lines.pop() ?? "";
    for (const line of lines) {
      if (stream === "stdout") host.onOutput(line);
      else host.remember(line);
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => consume(chunk, "stdout"));
  child.stderr?.on("data", (chunk: Buffer) => consume(chunk, "stderr"));
  child.once("exit", (code) => void host.onChildExit(child, token, code));

  const deadline = Date.now() + WAIT_FOR_HEALTH_MS;
  while (token === host.run && Date.now() < deadline) {
    if (await host.healthy()) {
      if (token !== host.run || host.child !== child) return;
      host.supervised = true;
      host.beginMonitor(token);
      host.readFiles();
      if (token !== host.run || host.child !== child) return;
      host.setState("running", null);
      return;
    }
    if (host.child !== child) break;
    await new Promise((done) => setTimeout(done, POLL_STEP_MS));
  }
  if (token !== host.run) return;
  const closing = ++host.run;
  await host.discardOwned();
  if (closing !== host.run || !host.enabled) return;
  host.scheduleRestart("timeout");
}

export function hostFailStartup(host: HostRuntime, manual: boolean, code: string): void {
  if (manual) {
    host.setState("failed", code);
    return;
  }
  host.scheduleRestart(code);
}

export async function hostOnChildExit(
  host: HostRuntime,
  child: ChildProcess,
  token: number,
  code: number | null,
): Promise<void> {
  if (host.child !== child) return;
  const wasSupervised = host.supervised;
  host.releaseOwnership();
  host.supervised = false;
  host.stopMonitor();
  if (!wasSupervised) return;
  if (token !== host.run || !host.enabled) return;
  host.scheduleRestart("exited");
}

export async function hostRestart(host: HostRuntime): Promise<HostStatus> {
  if (!host.ownsProcess) return host.status();
  await host.stop();
  return host.start();
}

export async function hostStop(host: HostRuntime): Promise<HostStatus> {
  host.run += 1;
  host.cancelRestart();
  const closing = host.run;
  await host.discardOwned();
  if (host.killing) await host.killing;
  if (host.starting) {
    try {
      await host.starting;
    } catch {
      // Ignore startup failures while stopping.
    }
  }
  if (closing !== host.run) return host.status();
  host.supervisor = { failures: 0, attempt: 0, restarts: 0 };
  host.setState("stopped", null);
  return host.status();
}

export async function hostRefresh(host: HostRuntime): Promise<HostStatus> {
  if (!host.serverDir) host.serverDir = host.findServerDir();
  host.readFiles();
  const token = host.run;
  const alive = await host.healthy();
  if (token !== host.run) return host.status();
  if (
    alive &&
    !host.restartTimer &&
    (host.state === "stopped" || host.state === "failed" || host.state === "unavailable")
  ) {
    host.releaseOwnership();
    host.startedAt = null;
    host.beginMonitor(token);
    host.setState("running", null);
    return host.status();
  }
  if (!alive && host.state === "running" && !host.child && !host.restartTimer) {
    host.setState("failed", "unresponsive");
    return host.status();
  }
  host.notify();
  return host.status();
}

export async function hostEnsureStarted(host: HostRuntime): Promise<void> {
  if (!host.enabled || !host.config) return;
  if (host.state === "running" || host.state === "starting") return;
  await host.start();
}

export async function hostShutdown(host: HostRuntime): Promise<void> {
  if (host.quitting) return;
  host.quitting = true;
  host.cancelRestart();
  host.stopMonitor();
  if (host.ownsProcess) await host.stop();
}
