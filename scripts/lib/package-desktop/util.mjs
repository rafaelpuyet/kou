import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function copyDir(from, to, filter) {
  cpSync(from, to, { recursive: true, filter });
}

export function pruneUnusedFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) pruneUnusedFiles(full);
    else if (entry.name.endsWith(".map") || entry.name.endsWith(".d.ts")) rmSync(full, { force: true });
  }
}

export function resolveDependency(pkgDir, name) {
  const parts = name.split("/");
  let dir = resolve(pkgDir);
  while (true) {
    if (basename(dir) !== "node_modules") {
      const candidate = join(dir, "node_modules", ...parts);
      if (existsSync(join(candidate, "package.json"))) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
