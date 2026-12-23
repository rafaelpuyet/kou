import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { log } from "../../logger.js";
import { readUserAttachment } from "../../session/conversation.js";
import { sttLanguage, transcribeAudio } from "../../voice/transcribe.js";
import { writeFileAtomicSync } from "../../atomic.js";
import { UPLOAD_ID } from "./http.js";
import type { PushChannelContext } from "./context.js";
import type { PushAttachment, PushTodo } from "./queue.js";
import { sanitizeTodo } from "./events.js";
import { readByWriting } from "./read-state.js";
import { sessionOf } from "./session.js";
import { checkpointedMessages, dispatchUserEvent, replyContext } from "./messages.js";

export interface VoiceUpload {
  name: string;
  caption: string;
  attachments?: PushAttachment[];
  replyTo?: number;
  todo?: PushTodo;
  sessionId?: string;
}

export function defaultTranscribe(): (audio: Uint8Array, name: string) => Promise<string | null> {
  return async (audio, name) => {
    const language = sttLanguage();
    const r = await transcribeAudio(audio, {
      filename: name,
      ...(language !== undefined ? { language } : {}),
    });
    return r.ok ? r.text : null;
  };
}

export async function audioMessage(ctx: PushChannelContext, path: string, bytes: Uint8Array, name: string, caption: string): Promise<string> {
  const spoken = await transcribeSafely(ctx, bytes, name);
  const suffix = caption === "" ? "" : ` ${caption}`;
  return spoken === null
    ? `[audio ${path} (untranscribed)]${suffix}`
    : `[audio ${path} (transcribed)]: ${spoken}${suffix}`;
}

export function voiceUploadDir(ctx: PushChannelContext): string {
  return join(ctx.opts.dataDir ?? "data", "push", "voice-uploads");
}

export function voiceUploadPath(ctx: PushChannelContext, id: string, name: string): string {
  return join(ctx.opts.dataDir ?? "data", "inbox", `${id}-${name}`);
}

export function readVoiceUpload(ctx: PushChannelContext, id: string): VoiceUpload | undefined {
  try {
    const metadata = JSON.parse(
      readFileSync(join(voiceUploadDir(ctx, ), `${id}.json`), "utf-8"),
    ) as VoiceUpload;
    if (
      typeof metadata.name === "string" &&
      /^[\w.\- ]{1,80}$/.test(metadata.name) &&
      typeof metadata.caption === "string" &&
      (metadata.replyTo === undefined ||
        (typeof metadata.replyTo === "number" && Number.isSafeInteger(metadata.replyTo) && metadata.replyTo > 0)) &&
      (metadata.todo === undefined || sanitizeTodo(metadata.todo) !== undefined) &&
      (metadata.sessionId === undefined || typeof metadata.sessionId === "string")
    )
      return metadata;
    throw new Error("Invalid voice upload receipt");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function acceptVoiceUpload(ctx: PushChannelContext, id: string, name: string, caption: string, bytes: Buffer, replyTo?: number, todo?: PushTodo, sessionId?: string, attachments?: PushAttachment[]): string {
  const delivered = ctx.queue.userUpload(id);
  const previous = delivered === undefined ? undefined : readUserAttachment(delivered.text);
  if (previous !== undefined) {
    processVoiceUpload(ctx, id);
    return previous.attachment.path;
  }
  const pending = readVoiceUpload(ctx, id);
  const path = voiceUploadPath(ctx, id, pending?.name ?? name);
  if (pending === undefined) {
    mkdirSync(voiceUploadDir(ctx, ), { recursive: true });
    writeFileSync(path, bytes, { flush: true });
    writeFileAtomicSync(
      join(voiceUploadDir(ctx, ), `${id}.json`),
      JSON.stringify({
        name,
        caption,
        attachments,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(todo !== undefined ? { todo } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      }),
    );
  }
  processVoiceUpload(ctx, id);
  return path;
}

export function processVoiceUpload(ctx: PushChannelContext, id: string): void {
  if (ctx.activeUploads.has(id)) return;
  ctx.activeUploads.add(id);
  void Promise.resolve()
    .then(async () => {
      const metadata = readVoiceUpload(ctx, id);
      const handler = ctx.handler;
      if (metadata === undefined || handler === null) return;
      let event = ctx.queue.userUpload(id);
      if (event === undefined) {
        const path = voiceUploadPath(ctx, id, metadata.name);
        const audio = await audioMessage(ctx,
          path,
          readFileSync(path),
          metadata.name,
          metadata.caption,
        );
        if (ctx.handler !== handler) return;
        const image = metadata.attachments?.[0];
        const text = image ? `[file ${image.path} (${image.mime})] ${audio}` : audio;
        const replyTo =
          metadata.replyTo !== undefined && replyContext(ctx, metadata.replyTo) !== undefined
            ? metadata.replyTo
            : undefined;
        event = ctx.queue.push({
          kind: "user",
          sessionId: sessionOf(ctx, metadata.sessionId),
          text,
          uploadId: id,
          ...(metadata.attachments ? { attachments: metadata.attachments } : {}),
          ...(replyTo !== undefined ? { replyTo } : {}),
          ...(metadata.todo !== undefined ? { todo: metadata.todo } : {}),
        });
        readByWriting(ctx, event);
      }
      // After the turn starts it may perform actions. The queue surfaces interrupted turns.
      const source = `push-${event.id}`;
      if (!ctx.queue.hasStartedTurn(source) && !checkpointedMessages(ctx).has(source)) await dispatchUserEvent(ctx, event);
      rmSync(join(voiceUploadDir(ctx, ), `${id}.json`), { force: true });
    })
    .catch((error: unknown) => {
      log.warn(
        `[push] voice upload processing failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    })
    .finally(() => ctx.activeUploads.delete(id));
}

export function resumeVoiceUploads(ctx: PushChannelContext): void {
  try {
    for (const file of readdirSync(voiceUploadDir(ctx, ))) {
      const id = basename(file, ".json");
      if (file.endsWith(".json") && UPLOAD_ID.test(id)) processVoiceUpload(ctx, id);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`[push] voice upload recovery failed: ${String(error)}`);
    }
  }
}

export async function transcribeSafely(ctx: PushChannelContext, bytes: Uint8Array, name: string): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const megabytes = Math.ceil(bytes.byteLength / (1024 * 1024));
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 180_000 + megabytes * 60_000).unref();
    });
    const text = await Promise.race([ctx.transcribe(bytes, name), timeout]);
    return text !== null && text.trim() !== "" ? text.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

