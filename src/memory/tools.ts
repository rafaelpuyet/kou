import { mkdir, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tool, zodSchema, type Tool } from "ai";
import { z } from "zod";
import { withPathLock, writeFileAtomic } from "../atomic.js";
import { invalidateFrozenSystem } from "../agent/system.js";
import { sha256Hex } from "../hash.js";
import { gated, MAX_FILE_CHARS, type ToolContext } from "../tools/context/context.js";
import { assertWritablePath, containsPath, resolveReal } from "../tools/paths.js";
import { isExcludedDir, searchPathsFor } from "./search/paths.js";
import { scrubMemoryContent, validateMemoryWrite } from "./watchdog.js";

const Path = z.string().min(1);
const MAX_DEPTH = 6;
const MAX_DOCUMENTS = 30;

function keyPath(path: string): string {
  const key = path.replaceAll("\\", "/");
  if (key === "") return "";
  if (/[:\x00-\x1f]/u.test(key) || key.split("/").some((part) =>
    part === "" || part.endsWith(".") || part.endsWith(" ") || isExcludedDir(part))) {
    throw new Error("Use a path inside memory, as returned by the memory tool.");
  }
  return key;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function linkedNotes(content: string): string[] {
  const notes = new Set<string>();
  for (const match of content.matchAll(/\[\[([^\]#|\n]+)(?:[#|][^\]\n]*)?\]\]/gu)) {
    const name = match[1]!.trim();
    if (name !== "") notes.add(/\.md$/iu.test(name) ? name : `${name}.md`);
  }
  return [...notes];
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

function outsideNoteStorage(target: string, dataRoot: string, profileRoot: string, memoryRoot: string): boolean {
  if (containsPath(join(dataRoot, "manual"), target) || containsPath(join(profileRoot, "skills"), target)) {
    return true;
  }
  const dedicatedProfileFolder = containsPath(profileRoot, memoryRoot) && relative(profileRoot, memoryRoot) !== "";
  return !dedicatedProfileFolder && containsPath(join(dataRoot, "profiles"), target);
}

export function createMemoryTools(ctx: ToolContext): Record<string, Tool> {
  const paths = searchPathsFor(ctx.dataDir, ctx.memoryOpts);
  const profileKey = relative(paths.profileBase, paths.profileRoot).replaceAll("\\", "/");
  const journalKey = relative(paths.memoryRoot, paths.journalRoot).replaceAll("\\", "/");
  const profileFiles = ["MEMORY.md", "USER.md"].map((name) => `${profileKey}/${name}`);

  function storagePath(input: string, mode: "list" | "read" | "write", linked = false): string {
    const key = keyPath(input);
    if (mode !== "list" && (key === "" || !/\.md$/iu.test(key))) {
      throw new Error("A memory note path must end with .md.");
    }
    const dataRoot = resolveReal(ctx.dataDir);
    const memoryRoot = resolveReal(paths.memoryRoot);
    const profileRoot = join(dataRoot, profileKey);
    const area = key.split("/", 1)[0]?.toLowerCase();
    const isProfileNote = profileFiles.includes(key);
    let target = join(memoryRoot, key);
    if (area === "journal") {
      const ownJournal = key === journalKey || key.startsWith(`${journalKey}/`);
      if (linked || mode === "write" || !ownJournal) {
        throw new Error("The system journal is read-only and belongs to the current profile.");
      }
    } else if (isProfileNote && !linked && mode !== "list") {
      target = join(dataRoot, key);
    } else if (area === "profiles" || outsideNoteStorage(target, dataRoot, profileRoot, memoryRoot)) {
      throw new Error("Path is outside the memory notes for the current profile.");
    }
    const real = resolveReal(target);
    if (relative(target, real) !== "") throw new Error("Memory path was redirected.");
    return mode === "write" ? assertWritablePath(real, [isProfileNote ? profileRoot : memoryRoot]) : real;
  }

  const list = tool({
    description: "Browse Markdown memory notes by folder. The root also gives the current profile notes and journal path.",
    inputSchema: zodSchema(z.object({ path: z.string().optional() })),
    execute: (input: { path?: string }) => gated("memory", ctx, { ...input, action: "list" }, async () => {
      const key = keyPath(input.path ?? "");
      const dir = storagePath(key, "list");
      const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
      });
      const children = entries.filter((entry) => !isExcludedDir(entry.name) &&
        (key !== "" || !["journal", "profiles"].includes(entry.name.toLowerCase())));
      const child = (name: string): string => key === "" ? name : `${key}/${name}`;
      return {
        path: key,
        folders: children.filter((entry) => entry.isDirectory()).map((entry) => child(entry.name)).sort(),
        notes: children.filter((entry) => entry.isFile() && /\.md$/iu.test(entry.name))
          .map((entry) => child(entry.name)).sort(),
        ...(key === "" ? { profile: profileFiles, journal: journalKey } : {}),
      };
    }),
  });

  const read = tool({
    description: "Open a path from the memory tool. Linked notes are included once, with omissions reported. Set raw to get the stored Markdown and its version before editing.",
    inputSchema: zodSchema(z.object({ path: Path, raw: z.boolean().optional() })),
    execute: (input: { path: string; raw?: boolean }) => gated("memory", ctx, { ...input, action: "read" }, async () => {
      const path = keyPath(input.path);
      const root = storagePath(path, "read");
      const content = await readFile(root, "utf-8");
      const version = sha256Hex(content);
      if (input.raw === true) return { path, content, version };

      if (content.length > MAX_FILE_CHARS) {
        return {
          path,
          version,
          documents: [{ path, content: content.slice(0, MAX_FILE_CHARS) }],
          omitted: [{ path, reason: "character limit" }],
          complete: false,
        };
      }
      const documents = [{ path, content }];
      let chars = content.length;
      const omitted: Array<{ path: string; reason: string }> = [];
      const seen = new Set([root]);
      const attempted = new Set([path]);
      const pending = linkedNotes(content).map((link) => ({ link, depth: 1 }));
      for (const { link, depth } of pending) {
        if (attempted.has(link)) continue;
        attempted.add(link);
        if (attempted.size > MAX_DOCUMENTS) {
          omitted.push({ path: link, reason: "document limit" });
          break;
        }
        if (depth > MAX_DEPTH) {
          omitted.push({ path: link, reason: "depth limit" });
          continue;
        }
        try {
          const abs = storagePath(link, "read", true);
          if (seen.has(abs)) continue;
          seen.add(abs);
          const text = await readFile(abs, "utf-8");
            if (chars + text.length > MAX_FILE_CHARS) {
              omitted.push({ path: link, reason: "character limit" });
              continue;
            }
            chars += text.length;
          documents.push({ path: link, content: text });
          for (const next of linkedNotes(text)) pending.push({ link: next, depth: depth + 1 });
        } catch (error) {
          omitted.push({ path: link, reason: isMissing(error) ? "not found" : "unavailable" });
        }
      }
      return { path, version, documents, omitted, complete: omitted.length === 0 };
    }),
  });

  const write = tool({
    description: "Create a Markdown memory note or replace it with the version from a raw read. Preserve wikilinks and leave fields that are already current as they are. The journal and identity are outside this tool.",
    inputSchema: zodSchema(z.object({
      path: Path,
      content: z.string(),
      version: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    })),
    execute: (input: { path: string; content: string; version?: string }, options?: { abortSignal?: AbortSignal }) =>
      gated("memory", ctx, { action: "write", path: input.path }, async () => {
        options?.abortSignal?.throwIfAborted();
        const path = keyPath(input.path);
        const abs = storagePath(path, "write");
        return withPathLock(abs, async () => {
          options?.abortSignal?.throwIfAborted();
          if (relative(abs, storagePath(path, "write")) !== "") throw new Error("Memory path changed during the edit.");
          const previous = await readIfPresent(abs);
          const version = previous === undefined ? undefined : sha256Hex(previous);
          if (version !== input.version) throw new Error("Memory version changed. Read the current raw note before editing.");
          if (previous === input.content) return { path, version, changed: false };
          const profileRoot = resolveReal(paths.profileRoot);
          if (profileFiles.includes(path)) validateMemoryWrite(abs, profileRoot, input.content, ctx.memoryLimits);
          else scrubMemoryContent(input.content);
          const existingLinks = new Set(linkedNotes(previous ?? ""));
          for (const link of linkedNotes(input.content)) {
            if (existingLinks.has(link)) continue;
            const source = storagePath(link, "read", true);
            if (relative(abs, source) === "" || (await stat(source).catch(() => undefined))?.isFile()) continue;
            throw new Error(`A new memory reference needs an existing note: ${link}`);
          }
          await mkdir(dirname(abs), { recursive: true });
          options?.abortSignal?.throwIfAborted();
          if (relative(abs, storagePath(path, "write")) !== "") throw new Error("Memory path changed during the edit.");
          await writeFileAtomic(abs, input.content);
          if (profileFiles.includes(path)) invalidateFrozenSystem(ctx.dataDir);
          return { path, version: sha256Hex(input.content), changed: true };
        });
      }),
  });

  const move = tool({
    description: "Moves a memory note to another path, keeping its content. The destination must not exist.",
    inputSchema: zodSchema(z.object({ path: Path, to: Path })),
    execute: (input: { path: string; to: string }, options?: { abortSignal?: AbortSignal }) =>
      gated("memory", ctx, { action: "move", path: input.path, to: input.to }, async () => {
        const from = storagePath(keyPath(input.path), "write");
        const to = storagePath(keyPath(input.to), "write");
        if (from === to) return { ok: true, path: input.path, moved: false };
        options?.abortSignal?.throwIfAborted();
        return withPathLock(from, async () => {
          if ((await stat(to).catch(() => undefined)) !== undefined) throw new Error("The destination already exists.");
          await mkdir(dirname(to), { recursive: true });
          await rename(from, to);
          return { ok: true, path: input.to, moved: true };
        });
      }),
  });

  const remove = tool({
    description: "Deletes one memory note. Read it first; pass its version when you have it so a changed note is not deleted.",
    inputSchema: zodSchema(z.object({
      path: Path,
      version: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    })),
    execute: (input: { path: string; version?: string }) =>
      gated("memory", ctx, { action: "delete", path: input.path }, async () => {
        const path = keyPath(input.path);
        const abs = storagePath(path, "write");
        return withPathLock(abs, async () => {
          const previous = await readIfPresent(abs);
          if (previous === undefined) throw new Error("Memory note not found.");
          if (input.version !== undefined && sha256Hex(previous) !== input.version) {
            throw new Error("Memory version changed. Read the current raw note before deleting.");
          }
          await unlink(abs);
          return { ok: true, deleted: path };
        });
      }),
  });

  return { memory_list: list, memory_read: read, memory_write: write, memory_move: move, memory_delete: remove };
}
