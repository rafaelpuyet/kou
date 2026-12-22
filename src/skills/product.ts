// Product skills ship under <root>/skills (resolved next to the code, else <cwd>/skills), copied
// to the installation on startup.
// Local learning survives updates: refresh only while the fingerprint matches.
// Deleted skills stay deleted; reset puts the shipped original back on demand.
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../atomic.js";
import { skillDirsOf, type SkillsPath } from "./locate.js";
import { isValidSkillName } from "./name.js";

export const PRODUCT_MANIFEST = ".product.json";

export type ProductManifest = Record<string, string>;

export interface ProductSyncResult {

  added: string[];

  refreshed: string[];

  edited: string[];

  deleted: string[];

  unchanged: string[];
}

export interface ProductRestoreResult {
  name: string;
  path: string;
}

function manifestPath(primaryDir: string): string {
  return join(resolve(primaryDir), PRODUCT_MANIFEST);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function readProductManifest(primaryDir: string): Promise<ProductManifest> {
  try {
    const raw = await readFile(manifestPath(primaryDir), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const out: ProductManifest = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && isValidSkillName(name)) out[name] = value;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeProductManifest(primaryDir: string, manifest: ProductManifest): Promise<void> {
  await mkdir(resolve(primaryDir), { recursive: true });
  await writeFileAtomic(manifestPath(primaryDir), JSON.stringify(manifest, null, 2));
}

async function walkFiles(root: string, relative = ""): Promise<string[]> {
  const dir = relative === "" ? root : join(root, relative);
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await walkFiles(root, next)));
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

/** Hashes the tree (not just SKILL.md): a locally edited reference blocks refresh. */
export async function fingerprintSkill(dir: string): Promise<string> {
  const root = resolve(dir);
  const hash = createHash("sha256");
  for (const file of (await walkFiles(root)).sort()) {
    hash.update(file);
    hash.update("\0");
    hash.update(await readFile(join(root, ...file.split("/"))));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function productSkillNames(productDir: string): Promise<string[]> {
  const root = resolve(productDir);
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidSkillName(entry.name)) continue;
    if (await isFile(join(root, entry.name, "SKILL.md"))) names.push(entry.name);
  }
  return names;
}

async function copySkillDir(source: string, target: string): Promise<void> {
  // Stage-and-swap: a failure mid-copy never leaves a half-written skill.
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const staged = join(
    parent,
    `.${basename(target)}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  try {
    await cp(source, staged, { recursive: true, force: true });
    const backup = join(parent, `.${basename(target)}.bak-${Date.now()}`);
    const hadTarget = await isFile(join(target, "SKILL.md"));
    if (hadTarget) await rename(target, backup);
    try {
      await rename(staged, target);
    } catch (err) {
      if (hadTarget) await rename(backup, target).catch(() => undefined);
      throw err;
    }
    if (hadTarget) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
  } catch (err) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}


function productPair(skillsPath: SkillsPath): { primaryDir: string; productDir: string } | null {
  const dirs = skillDirsOf(skillsPath);
  const primaryDir = dirs[0];
  const productDir = dirs[1];
  if (primaryDir === undefined || productDir === undefined) return null;
  if (resolve(primaryDir) === resolve(productDir)) return null;
  return { primaryDir, productDir };
}


export async function syncProductSkills(skillsPath: SkillsPath): Promise<ProductSyncResult> {
  const result: ProductSyncResult = {
    added: [],
    refreshed: [],
    edited: [],
    deleted: [],
    unchanged: [],
  };
  const pair = productPair(skillsPath);
  if (pair === null) return result;
  const { primaryDir, productDir } = pair;
  const manifest = await readProductManifest(primaryDir);
  let dirty = false;
  for (const name of (await productSkillNames(productDir)).sort()) {
    const source = join(resolve(productDir), name);
    const target = join(resolve(primaryDir), name);
    const sourceHash = await fingerprintSkill(source);
    const tracked = manifest[name] !== undefined;
    if (!(await isFile(join(target, "SKILL.md")))) {
      if (tracked) {
        result.deleted.push(name);
        continue;
      }
      await copySkillDir(source, target);
      manifest[name] = sourceHash;
      dirty = true;
      result.added.push(name);
      continue;
    }
    if (!tracked) {
      // Same-named local skill wins.
      result.edited.push(name);
      continue;
    }
    if ((await fingerprintSkill(target)) !== manifest[name]) {
      result.edited.push(name);
      continue;
    }
    if (sourceHash !== manifest[name]) {
      await copySkillDir(source, target);
      manifest[name] = sourceHash;
      dirty = true;
      result.refreshed.push(name);
      continue;
    }
    result.unchanged.push(name);
  }
  if (dirty) await writeProductManifest(primaryDir, manifest);
  return result;
}


export async function restoreProductSkill(
  skillsPath: SkillsPath,
  name: string,
): Promise<ProductRestoreResult | null> {
  const pair = productPair(skillsPath);
  if (pair === null || !isValidSkillName(name)) return null;
  const { primaryDir, productDir } = pair;
  const source = join(resolve(productDir), name);
  if (!(await isFile(join(source, "SKILL.md")))) return null;
  const target = join(resolve(primaryDir), name);
  await copySkillDir(source, target);
  const manifest = await readProductManifest(primaryDir);
  manifest[name] = await fingerprintSkill(source);
  await writeProductManifest(primaryDir, manifest);
  return { name, path: join(target, "SKILL.md") };
}
