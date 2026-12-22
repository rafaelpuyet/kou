import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

export function pathFrom(cwd: string, path: string): string {
  if (process.platform === "win32" && /^[\\/](?![\\/])/.test(path)) {
    return parse(cwd).root + path.slice(1);
  }
  if (isAbsolute(path)) return path;
  if (process.platform === "win32" && /^[a-z]:/i.test(path)) return resolve(cwd, path);
  return cwd.endsWith(sep) ? cwd + path : cwd + sep + path;
}

export function resolveReal(path: string): string {
  let current = pathFrom(process.cwd(), path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current || lstatSync(current, { throwIfNoEntry: false }) !== undefined) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

export function containsPath(root: string, target: string): boolean {
  const canonical = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const r = canonical(root);
  const t = canonical(target);
  return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function assertWithinRoots(path: string, roots: readonly string[] | undefined, kind: "readable" | "writable"): string {
  const real = resolveReal(path);
  if (roots !== undefined && !roots.some((root) => containsPath(resolveReal(root), real))) {
    throw new Error(`path is outside the ${kind} roots (${real})`);
  }
  return real;
}

export function assertWritablePath(path: string, roots: readonly string[] | undefined): string {
  return assertWithinRoots(path, roots, "writable");
}
