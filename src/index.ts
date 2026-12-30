// Starts the native server. Supervisors of earlier releases, which stay in place when a server
// updates itself, only know how to run this file.
import { spawn } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const released = local(`./bin/${process.platform}-${process.arch}/kou`);
if (existsSync(released)) chmodSync(released, 0o755);
const server = existsSync(released) ? released : local("../target/release/kou");
const child = spawn(server, process.argv.slice(2), { stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  console.error(`[kou] ${error.message}`);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 1));
