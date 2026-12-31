// Puts Microsoft's ONNX Runtime library for Linux in a folder: node scripts/onnxruntime.mjs <folder>
// The server loads it from beside itself. It runs on glibc 2.28 or newer, like Node 22.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The version must offer the API level that `ort` asks for in crates/kou-local-runtime/Cargo.toml.
const VERSION = "1.31.0";
const PACKAGES = {
  x64: { name: "x64", sha256: "cc5c72baf5ae5c8238a6841f0897227be2d02826b9cf98eaf02fdefaeeb03a57" },
  arm64: { name: "aarch64", sha256: "c5b8b3cca31f3d643a3b313b8f42e2d0f16a4fcefd02cda343d97bd5306afaab" },
};

export async function fetchOnnxRuntime(folder, arch = process.arch) {
  const library = join(folder, "libonnxruntime.so");
  if (existsSync(library)) return;
  const source = PACKAGES[arch];
  if (source === undefined) throw new Error(`ONNX Runtime has no Linux package for ${arch}`);
  const name = `onnxruntime-linux-${source.name}-${VERSION}`;
  const response = await fetch(`https://github.com/microsoft/onnxruntime/releases/download/v${VERSION}/${name}.tgz`);
  if (!response.ok) throw new Error(`the ONNX Runtime download answered ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== source.sha256) {
    throw new Error("the ONNX Runtime download failed verification");
  }
  const work = mkdtempSync(join(tmpdir(), "kou-onnxruntime-"));
  try {
    writeFileSync(join(work, "package.tgz"), bytes);
    const members = [`${name}/lib/libonnxruntime.so.${VERSION}`, `${name}/LICENSE`];
    const unpacked = spawnSync("tar", ["-xzf", "package.tgz", ...members], { cwd: work, stdio: "inherit" });
    if (unpacked.status !== 0) throw new Error("the ONNX Runtime package could not be unpacked");
    mkdirSync(folder, { recursive: true });
    copyFileSync(join(work, members[1]), join(folder, "libonnxruntime.LICENSE"));
    copyFileSync(join(work, members[0]), library);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // The Windows server carries the library inside.
  if (process.platform === "linux") await fetchOnnxRuntime(resolve(process.argv[2] ?? "target/release"));
}
