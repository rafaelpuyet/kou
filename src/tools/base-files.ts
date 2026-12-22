import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { assertWithinRoots, assertWritablePath, containsPath, pathFrom, resolveReal } from "./paths.js";
import { currentRunScope } from "./run-scope.js";
import { invalidateFrozenSystem } from "../agent/system.js";
import { withPathLock, writeFileAtomic } from "../atomic.js";
import { sha256Hex } from "../hash.js";
import { detectLineEnding, environmentLineEnding, withLineEnding } from "../text.js";
import { applyFuzzyEdit } from "./fuzzy-edit.js";
import { validateMemoryWrite } from "../memory/watchdog.js";
import { skillWriteTarget } from "../skills/write.js";
import { sniffImage, unsupportedForVision } from "./image-info.js";
import {
  isAudioInputSupported,
  isDocumentInputSupported,
  mediaKind,
  mediaModelOutput,
  supportsModality,
  withMedia,
} from "./media.js";
import { mediaType } from "../media-type.js";
import { bindPath } from "./base-helpers.js";
import type { BoundPath } from "./base-helpers.js";
import { gated } from "./context/context-approval.js";
import { MAX_FILE_CHARS, MAX_IMAGE_BYTES, MAX_MEDIA_BYTES } from "./context/context-limits.js";
import { truncate } from "./context/context-text.js";
import type { ToolContext } from "./context/context-types.js";

/** Reads audio for `transcribe`. The bytes leave the machine for the STT provider. */
export async function readAudioFor(ctx: ToolContext, path: string): Promise<Uint8Array> {
  const abs = pathFrom(resolve(ctx.dataDir), path);
  return readFile(assertWithinRoots(abs, ctx.readableRoots, "readable"));
}

/** Folded on Windows: `C:\F` and `c:\f` are the same file. */
function fileKey(abs: string): string {
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** Text about to be rewritten. Decoding bytes that are not UTF-8 would replace them for good. */
async function readForRewrite(abs: string, path: string): Promise<string> {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(abs));
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    throw new Error(`file is not valid UTF-8: ${path}; it was left untouched. Convert it to UTF-8 first, or change it with a tool that knows its encoding`);
  }
}

function keepBom(previous: string, next: string): string {
  return previous.startsWith("\uFEFF") && !next.startsWith("\uFEFF") ? `\uFEFF${next}` : next;
}

export function createFileTools(ctx: ToolContext): {
  read: Tool;
  write: Tool;
  edit: Tool;
  filePath: (input: string, writing?: boolean) => BoundPath;
} {
  // Paths read by this context with their hash: the overwrite guard refuses stale bytes.
  const readFiles = new Map<string, string>();
  const readableRoots = ctx.readableRoots;
  const writableRoots = ctx.writableRoots;
  const filePath = (input: string, writing = false) => bindPath(() => {
    const abs = pathFrom(resolve(ctx.dataDir), input);
    if (!writing) return assertWithinRoots(abs, readableRoots, "readable");
    const target = assertWritablePath(abs, writableRoots);
    if (ctx.protectedWriteRoots?.some((root) => containsPath(resolve(root), resolve(abs)) || containsPath(resolveReal(root), target))) {
      throw new Error("This skill is outside the reviewer's write scope.");
    }
    return target;
  });

  const read = tool({
    description:
      "Reads a file (path relative to DATA_DIR or absolute). Text files return their content; " +
      "images, audio, video and PDF documents are attached to the conversation when the active model supports that modality. " +
      "For large text files, read a line range with offset (1-based) and limit (max lines) instead of using the shell.",
    inputSchema: zodSchema(z.object({
      path: z.string().min(1).describe("Path relative to DATA_DIR or absolute"),
      offset: z.number().int().min(1).optional().describe("First line to read (1-based, default 1)"),
      limit: z.number().int().min(1).optional().describe("Maximum number of lines to return"),
    })),
    toModelOutput: mediaModelOutput,
    execute: async (input: { path: string; offset?: number; limit?: number }) => {
      const path = filePath(input.path);
      return gated("read", ctx, input, async () => {
        const abs = path.real();
        const mime = mediaType(abs);
        const kind = mediaKind(mime);
        const capabilities = currentRunScope()?.capabilities ?? ctx.capabilities;
        if (kind === "image") {
          const st = await stat(abs);
          if (st.size > MAX_IMAGE_BYTES) throw new Error(`image too large: ${st.size} bytes`);
          const buffer = await readFile(abs);
          const info = sniffImage(buffer);
          if (info.mime === "") throw new Error(`unsupported image: ${basename(abs) || abs}`);
          const unsupported = unsupportedForVision(info);
          if (unsupported !== null) {
            return { path: input.path, mime: info.mime, bytes: buffer.byteLength, note: unsupported };
          }
          if (!supportsModality(capabilities, "image")) {
            throw new Error(`image input is not supported by the active model (${info.mime})`);
          }
          return withMedia(
            { path: input.path, mime: info.mime, bytes: buffer.byteLength },
            [{ path: abs, mime: info.mime }],
          );
        }
        if (kind === "audio" || kind === "video" || kind === "document") {
          if (!supportsModality(capabilities, kind)) {
            throw new Error(`${kind} input is not supported by the active model (${mime})`);
          }
          if (kind === "audio" && !isAudioInputSupported(mime)) {
            throw new Error(`audio input format is not supported (${mime}); use wav or mp3`);
          }
          if (kind === "document" && !isDocumentInputSupported(mime)) {
            throw new Error(`document input format is not supported (${mime}); use PDF`);
          }
          const st = await stat(abs);
          if (st.size > MAX_MEDIA_BYTES) throw new Error(`${kind} too large: ${st.size} bytes`);
          return withMedia({ path: input.path, mime, bytes: st.size }, [{ path: abs, mime }]);
        }
        const content = await readFile(abs, "utf-8");
        readFiles.set(fileKey(abs), sha256Hex(content));
        if (input.offset === undefined && input.limit === undefined) {
          return { path: input.path, content: truncate(content, MAX_FILE_CHARS) };
        }
        const lines = content.split("\n");
        const offset = input.offset ?? 1;
        const start = offset - 1;
        const selected = lines.slice(start, input.limit === undefined ? undefined : start + input.limit);
        return {
          path: input.path,
          content: truncate(selected.join("\n"), MAX_FILE_CHARS),
          range: { offset, lines: selected.length, totalLines: lines.length },
        };
      }, { path: path.validate });
    },
  });

  const write = tool({
    description:
      "Writes a text file (path relative to DATA_DIR or absolute). " +
      "Replacing an existing one requires having read it first and it being unchanged on disk since.",
    inputSchema: zodSchema(
      z.object({
        path: z.string().min(1).describe("Path relative to DATA_DIR or absolute"),
        content: z.string().describe("Content to write"),
      }),
    ),
    execute: async (input: { path: string; content: string }, options?: { abortSignal?: AbortSignal }) => {
      const path = filePath(input.path, true);
      return gated("write", ctx, { path: input.path }, async () => {
        // A write launched before the cut must not land after it: that turn is gone.
        options?.abortSignal?.throwIfAborted();
        const abs = path.real();
        // Read-check-write inside the per-path lock: two batch writes must not clobber.
        return withPathLock(fileKey(abs), async () => {
          options?.abortSignal?.throwIfAborted();
          path.validate();
          const existing = await stat(abs).catch(() => null);
          let previous: string | null = null;
          if (existing !== null) {
            const readHash = readFiles.get(fileKey(abs));
            if (readHash === undefined) {
              throw new Error(
                `file already exists: ${input.path}; read it first, merge your changes, then write again`,
              );
            }
            previous = await readForRewrite(abs, input.path);
            if (sha256Hex(previous) !== readHash) {
              throw new Error(
                `file changed on disk since it was read: ${input.path}; read it again, merge your changes, then write again`,
              );
            }
          }
          // A new file takes the environment's ending; replacing one keeps the ending it had.
          const eol = detectLineEnding(previous ?? "", environmentLineEnding());
          const content = keepBom(previous ?? "", withLineEnding(input.content, eol));
          await mkdir(resolve(abs, ".."), { recursive: true });
          const memoryDir = ctx.memoryDir ?? ctx.dataDir;
          validateMemoryWrite(abs, memoryDir, content, ctx.memoryLimits);
          // Atomic replace: a crash or a full disk mid-write must not truncate the file.
          await writeFileAtomic(abs, content, existing === null ? undefined : existing.mode & 0o777);
          if (skillWriteTarget(abs, ctx.skillsDir)) invalidateFrozenSystem(ctx.dataDir);
          readFiles.set(fileKey(abs), sha256Hex(content));
          return {
            path: input.path,
            bytes: Buffer.byteLength(content, "utf-8"),
          };
        });
      }, { path: path.validate });
    },
  });

  const edit = tool({
    description: "Replaces text in a file with exact and fuzzy matching.",
    inputSchema: zodSchema(
      z.object({
        path: z.string().min(1).describe("Path relative to DATA_DIR or absolute"),
        oldText: z.string().min(1),
        newText: z.string(),
      }),
    ),
    execute: async (input: { path: string; oldText: string; newText: string }, options?: { abortSignal?: AbortSignal }) => {
      const path = filePath(input.path, true);
      return gated("edit", ctx, { path: input.path }, async () => {
        // Same as `write`: a cut turn must not edit a file after the fact.
        options?.abortSignal?.throwIfAborted();
        const abs = path.real();
        // Same per-path lock as `write`: the second edit would overwrite the first.
        return withPathLock(fileKey(abs), async () => {
          options?.abortSignal?.throwIfAborted();
          path.validate();
          const content = await readForRewrite(abs, input.path);
          if (ctx.requireFreshReadForEdit && readFiles.get(fileKey(abs)) !== sha256Hex(content)) {
            throw new Error(`read the current version of ${input.path} before editing it`);
          }
          const r = applyFuzzyEdit(content, input.oldText, input.newText);
          const next = keepBom(content, r.content);
          if (r.noChange === true) {
            // Nothing changed on disk, so the bytes just read are still current.
            readFiles.set(fileKey(abs), sha256Hex(content));
            return { path: input.path, ok: true, strategy: r.strategy, no_change: true };
          }
          const memoryDir = ctx.memoryDir ?? ctx.dataDir;
          validateMemoryWrite(abs, memoryDir, next, ctx.memoryLimits);
          // Refresh the hash: the change on disk was ours, so a later write passes.
          await writeFileAtomic(abs, next, (await stat(abs)).mode & 0o777);
          if (skillWriteTarget(abs, ctx.skillsDir)) invalidateFrozenSystem(ctx.dataDir);
          readFiles.set(fileKey(abs), sha256Hex(next));
          return { path: input.path, ok: true, strategy: r.strategy };
        });
      }, { path: path.validate });
    },
  });

  return { read, write, edit, filePath };
}
