// Release build of a native program without the paths of the machine that built it.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** Builds the crate in `dir` and returns the folder with its artifacts. */
export function buildNative(dir, rustflags = []) {
  const remap = [root, process.env.CARGO_HOME, homedir()]
    .filter(Boolean)
    .map((path) => `--remap-path-prefix=${path}=build`);
  const target = join(dir, "target");
  const result = spawnSync("cargo", ["build", "--locked", "--release", "--target-dir", target], {
    cwd: dir,
    stdio: "inherit",
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: [...remap, ...rustflags].join("\x1f") },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo build failed in ${dir}`);
  return join(target, "release");
}

export const buildServer = () => buildNative(root);

// The voice program matches the CPU target of the shipped x64 voice runtime.
export const buildPhonon = () =>
  buildNative(
    join(root, "native", "phonon"),
    process.arch === "x64" && process.platform === "win32" ? ["-Ctarget-cpu=x86-64-v3"] : [],
  );
