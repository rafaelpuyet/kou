import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const dir = resolve(root, "native/phonon");
const flags = [root, process.env.CARGO_HOME, homedir()].filter(Boolean)
  .map((path) => `--remap-path-prefix=${path}=build`);
// Match the CPU target of the shipped x64 voice runtime.
if (process.arch === "x64" && process.platform === "win32") flags.push("-Ctarget-cpu=x86-64-v3");
const result = spawnSync("cargo", ["build", "--locked", "--release", "--target-dir", "target"], {
  cwd: dir,
  stdio: "inherit",
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
