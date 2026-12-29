import { spawn, type ChildProcess } from "node:child_process";
import {
  BACKOFF_MS,
  HEALTH_FAILURE_LIMIT,
  HEALTH_STEP_MS,
  STABLE_AFTER_MS,
} from "./host-config";
import { syncKeyedProviders } from "./host-providers";
import type { HostRuntime } from "./host-runtime";

export function hostReleaseOwnership(host: HostRuntime): void {
  host.child = null;
  host.ownsProcess = false;
  host.startedAt = null;
  host.pairCode = null;
  host.pairExpiresAt = null;
  host.tunnelUrl = null;
}

export async function hostKillTree(child: ChildProcess): Promise<void> {
  if (process.platform === "win32" && child.pid) {
    await new Promise<void>((done) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("exit", () => done());
      killer.once("error", () => done());
    });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // Process already gone.
    }
  }
  await new Promise<void>((done) => {
    if (child.exitCode !== null) {
      done();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      done();
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
  });
}

export async function hostDiscardOwned(host: HostRuntime): Promise<void> {
  const child = host.child;
  const owned = host.ownsProcess;
  host.releaseOwnership();
  host.supervised = false;
  host.stopMonitor();
  if (owned && child) {
    const kill = host.killTree(child);
    host.killing = kill;
    try {
      await kill;
    } finally {
      if (host.killing === kill) host.killing = null;
    }
  }
}

export function hostCancelRestart(host: HostRuntime): void {
  if (host.restartTimer) clearTimeout(host.restartTimer);
  host.restartTimer = null;
}

export function hostArmRestart(host: HostRuntime, delay: number): void {
  host.cancelRestart();
  host.setState("starting", null);
  const token = host.run;
  host.restartTimer = setTimeout(() => {
    host.restartTimer = null;
    if (token !== host.run || !host.enabled) return;
    void host.launch(false).finally(() => {
      host.starting = null;
    });
  }, delay);
}

export function hostScheduleRestart(host: HostRuntime, code: string): void {
  host.supervisor.failures = 0;
  host.supervisor.attempt += 1;
  host.supervisor.restarts += 1;
  host.armRestart(
    BACKOFF_MS[Math.min(host.supervisor.attempt, BACKOFF_MS.length) - 1] ??
      BACKOFF_MS[BACKOFF_MS.length - 1]!,
  );
  void code;
}

export function hostBeginMonitor(host: HostRuntime, token: number): void {
  host.stopMonitor();
  void syncKeyedProviders(host);
  host.healthTimer = setInterval(() => {
    if (token !== host.run) {
      host.stopMonitor();
      return;
    }
    void host.checkHealth(token);
  }, HEALTH_STEP_MS);
}

export function hostStopMonitor(host: HostRuntime): void {
  if (host.healthTimer) clearInterval(host.healthTimer);
  host.healthTimer = null;
  host.checking = false;
}

export async function hostCheckHealth(host: HostRuntime, token: number): Promise<void> {
  if (host.checking) return;
  if (token !== host.run || (host.ownsProcess && !host.child)) return;
  host.checking = true;
  try {
    const alive = await host.healthy();
    if (token !== host.run || (host.ownsProcess && !host.child)) return;
    if (alive) {
      host.supervisor.failures = 0;
      await syncKeyedProviders(host);
      if (host.startedAt && Date.now() - host.startedAt >= STABLE_AFTER_MS) {
        host.supervisor.attempt = 0;
      }
      return;
    }
    host.supervisor.failures += 1;
    if (host.supervisor.failures < HEALTH_FAILURE_LIMIT) return;
    host.supervisor.failures = 0;
    if (!host.ownsProcess) {
      // An adopted server stopped responding: start and supervise our own.
      host.stopMonitor();
      host.supervisor.attempt += 1;
      host.supervisor.restarts += 1;
      host.armRestart(
        BACKOFF_MS[Math.min(host.supervisor.attempt, BACKOFF_MS.length) - 1] ??
          BACKOFF_MS[BACKOFF_MS.length - 1]!,
      );
      return;
    }
    const closing = ++host.run;
    await host.discardOwned();
    if (closing !== host.run || !host.enabled) return;
    host.supervisor.attempt += 1;
    host.supervisor.restarts += 1;
    host.armRestart(
      BACKOFF_MS[Math.min(host.supervisor.attempt, BACKOFF_MS.length) - 1] ??
        BACKOFF_MS[BACKOFF_MS.length - 1]!,
    );
  } finally {
    host.checking = false;
  }
}
