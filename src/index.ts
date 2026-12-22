import { log } from "./logger.js";
// Headless daemon of kou: gateway + routine + self-review.
// No REPL. Runs in Docker or as a service.
import { composeApp } from "./app.js";
import { setDefaultResultOrder } from "node:dns";

// A host that resolves an address family with no route — a container without IPv6, a laptop
// behind a broken tunnel — turns every outbound call into a sixty-second timeout, and the
// failure reads like a broken integration. IPv4 first, IPv6 when there is nothing else.
setDefaultResultOrder("ipv4first");

// Swallow SIGUSR1 before anything else can run: it is the inspector-activation
// vector that would expose the vault key through Runtime.evaluate on process.env.
process.on("SIGUSR1", () => {});

// Signal handling starts with the boot, not after it. Handlers installed only
// once `composeApp` resolves leave a window — a slow first boot downloads the
// ONNX models — where SIGTERM is nobody's to handle: the process dies by default
// disposition, with no log line and a bare 143. Before the app exists there is
// nothing to drain (every boot write goes through the atomic writer, and the
// seeds and the migration are idempotent), so the signal is answered at once.
let app: Awaited<ReturnType<typeof composeApp>> | undefined;
let shuttingDown = false;

const requestStop = (sig: NodeJS.Signals): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (app === undefined) {
    log.info(`[kou] ${sig} during startup: exiting before the daemon is up`);
    process.exit(0);
  }
  log.info(`[kou] ${sig}: stopping…`);
  void app.stop().finally(() => process.exit(0));
};
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => requestStop(sig));

let composed: Awaited<ReturnType<typeof composeApp>>;
try {
  composed = await composeApp();
} catch (err) {
  // A second instance is an expected answer, not a crash: one line and exit.
  log.error(`[kou] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
app = composed;

log.info(
  `kou ready with model ${composed.getModel() || "(no model)"} ` +
    `[tools=${composed.registry.list().length}] ` +
    `[routine=${composed.routine.listStatus().map((s) => s.name).join(",") || "none"}]`,
);

// A long-running service must not die because one promise lost its catch: log it
// (the logger redacts) and keep running. Uncaught exceptions are unrecoverable,
// so those still exit — but with a log line instead of a silent death.
process.on("unhandledRejection", (reason) => {
  log.error(`[kou] unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

// Swallow SIGUSR1 is registered at the top, before the boot, so the inspector
// cannot be activated at any point of the process's life.

process.on("uncaughtException", (err) => {
  log.error(`[kou] uncaught exception: ${err instanceof Error ? err.message : String(err)}`);
  if (app === undefined) process.exit(1);
  void app.stop().finally(() => process.exit(1));
});

// Keep the event loop alive even without a channel (no routine enabled, no
// other real timer). The interval is the load-bearing handle: a pending
// `await new Promise(() => {})` does NOT hold the loop, so this timer is what
// parks the daemon. Do not "clean it up" as a leftover — without it the
// process exits 13 the moment nothing else keeps the loop busy.
setInterval(() => {}, 60_000);
