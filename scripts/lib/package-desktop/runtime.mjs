import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pruneUnusedFiles, resolveDependency, writeJson } from "./util.mjs";

const RUNTIME_ROOTS = [
  "@huggingface/transformers",
  "onnxruntime-node",
  "@ricky0123/vad-node",
];
const RUNTIME_SKIP = new Set(["onnxruntime-web"]);
export const RUNTIME_REQUIRED = [
  "node_modules/@huggingface/transformers/package.json",
  "node_modules/@huggingface/transformers/dist/transformers.node.mjs",
  "node_modules/@huggingface/transformers/node_modules/onnxruntime-node/package.json",
  "node_modules/@huggingface/transformers/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime_binding.node",
  "node_modules/@huggingface/transformers/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll",
  "node_modules/onnxruntime-node/package.json",
  "node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node",
  "node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll",
  "node_modules/@ricky0123/vad-node/package.json",
];

// The packaged server installs the local-model runtime from the public npm registry on first
// use when the release feed is unavailable: each package keeps its lockfile URL and integrity.
export function writeRuntimePackagesManifest(serverStage, packageDirs) {
  const lock = JSON.parse(readFileSync(join(serverStage, "package-lock.json"), "utf8"));
  const entries = lock.packages ?? {};
  const packages = packageDirs.map((dir) => {
    const entry = entries[`node_modules/${dir}`];
    if (entry === undefined || typeof entry.resolved !== "string" || typeof entry.integrity !== "string") {
      throw new Error(`runtime package ${dir} is missing from package-lock.json`);
    }
    return { dir, resolved: entry.resolved, integrity: entry.integrity };
  });
  if (packages.length === 0) throw new Error("the local runtime has no packages");
  writeJson(join(serverStage, "runtime-packages.json"), { packages });
  console.log(`[package] wrote runtime-packages.json (${packages.length} packages)`);
}

// Copies the runtime dependency closure into its own stage and returns each package's path
// relative to node_modules (the same layout the npm tarballs reproduce at install).
export function splitRuntimeStage(modulesRoot, runtimeRoot) {
  const runtimeModules = join(runtimeRoot, "node_modules");
  mkdirSync(runtimeModules, { recursive: true });
  const copied = new Set();
  const copyPackage = (pkgDir) => {
    if (copied.has(pkgDir)) return;
    copied.add(pkgDir);
    const rel = relative(modulesRoot, pkgDir);
    if (rel.startsWith("..")) throw new Error(`runtime package is outside the server stage: ${pkgDir}`);
    const dest = join(runtimeModules, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(pkgDir, dest, {
      recursive: true,
      dereference: true,
      filter: (source) => {
        const inner = relative(pkgDir, source);
        return inner === "" || (inner !== "node_modules" && !inner.startsWith(`node_modules${sep}`));
      },
    });
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (RUNTIME_SKIP.has(dep)) continue;
      const depDir = resolveDependency(pkgDir, dep);
      if (depDir === null) throw new Error(`runtime dependency ${dep} is missing for ${pkgDir}`);
      copyPackage(depDir);
    }
    for (const dep of Object.keys(pkg.optionalDependencies ?? {})) {
      if (RUNTIME_SKIP.has(dep)) continue;
      const depDir = resolveDependency(pkgDir, dep);
      if (depDir !== null) copyPackage(depDir);
    }
  };
  for (const name of RUNTIME_ROOTS) {
    const root = join(modulesRoot, ...name.split("/"));
    if (!existsSync(join(root, "package.json"))) throw new Error(`runtime package ${name} is missing`);
    copyPackage(root);
  }
  return [...copied].map((pkgDir) => relative(modulesRoot, pkgDir).split(sep).join("/")).sort();
}

function pruneBinaries(binRoot) {
  if (!existsSync(binRoot)) return;
  for (const platform of readdirSync(binRoot)) {
    const platformDir = join(binRoot, platform);
    if (platform !== "win32") {
      rmSync(platformDir, { recursive: true, force: true });
      continue;
    }
    for (const arch of readdirSync(platformDir)) {
      if (arch !== "x64") rmSync(join(platformDir, arch), { recursive: true, force: true });
    }
  }
}

function pruneTransformers(runtimeModules) {
  const transformersDist = join(runtimeModules, "@huggingface", "transformers", "dist");
  if (!existsSync(transformersDist)) return;
  for (const name of readdirSync(transformersDist)) {
    if (!name.startsWith("transformers.node.") || name.endsWith(".map")) {
      rmSync(join(transformersDist, name), { recursive: true, force: true });
    }
  }
  const runtimeWeb = join(runtimeModules, "@huggingface", "transformers", "node_modules", "onnxruntime-web");
  rmSync(runtimeWeb, { recursive: true, force: true });
}

export function pruneRuntimeStage(runtimeRoot) {
  const modules = join(runtimeRoot, "node_modules");
  pruneBinaries(join(modules, "onnxruntime-node", "bin", "napi-v6"));
  pruneBinaries(join(modules, "@huggingface", "transformers", "node_modules", "onnxruntime-node", "bin", "napi-v3"));
  pruneTransformers(modules);
  pruneUnusedFiles(modules);
  for (const required of RUNTIME_REQUIRED) {
    if (!existsSync(join(runtimeRoot, required))) {
      throw new Error(`local runtime is missing required file: ${required}`);
    }
  }
}

export function pruneServerStage(serverStage) {
  const modules = join(serverStage, "node_modules");
  for (const name of [
    "@huggingface",
    "@ricky0123",
    "onnxruntime-node",
    "onnxruntime-web",
  ]) {
    rmSync(join(modules, name), { recursive: true, force: true });
  }
  // Effect ships both TypeScript sources and compiled dist; exports point to dist.
  rmSync(join(modules, "effect", "src"), { recursive: true, force: true });
  // The server loads gpt-tokenizer through require: keep the CJS build and data only.
  rmSync(join(modules, "gpt-tokenizer", "esm"), { recursive: true, force: true });
  rmSync(join(modules, "gpt-tokenizer", "src"), { recursive: true, force: true });
  if (existsSync(modules)) pruneUnusedFiles(modules);
}
