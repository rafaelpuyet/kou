import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createHash, randomBytes } from "node:crypto";
import { TodoRequestSchema, UploadQuerySchema } from "@kou/protocol";
import { readUserAttachment } from "../../session/conversation.js";
import { mediaType } from "../../media-type.js";
import { listTodoItems, loadTodoItems } from "../../tools/todo/todo-store.js";
import type { PushChannelContext } from "./context.js";
import type { PushAttachment, PushTodo } from "./queue.js";
import { sanitizeTodo } from "./events.js";
import {
  formFile,
  formText,
  json,
  MAX_AUDIO_UPLOAD,
  MAX_TEXT,
  MAX_UPLOAD,
  readBytes,
  readFormData,
  TooLarge,
  UPLOAD_ID,
  uploadName,
} from "./http.js";
import { enqueueMessage, dispatchUserEvent } from "./messages.js";
import { sessionForRoute } from "./session.js";
import { acceptVoiceUpload, voiceUploadPath } from "./voice-uploads.js";

function parseTodo(raw: string): PushTodo | undefined {
  try {
    const result = TodoRequestSchema.safeParse(JSON.parse(raw));
    return result.success ? sanitizeTodo(result.data) : undefined;
  } catch {
    return undefined;
  }
}

export async function handleMediaRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/compose") {
    let form: FormData;
    try {
      form = await readFormData(req, MAX_UPLOAD + 1024 * 1024);
    } catch (err) {
      if (err instanceof TooLarge) throw err;
      json(res, 400, { error: "Expected multipart/form-data" });
      return true;
    }
    if (ctx.handler === null) {
      json(res, 503, { error: "channel has no agent" });
      return true;
    }
    const fields = new Set<string>();
    let invalid = false;
    form.forEach((value, key) => {
      const file = key === "image" || key === "audio";
      if (fields.has(key) || file !== (typeof value !== "string") ||
          (!file && !["sessionId", "text", "replyTo", "todo"].includes(key))) invalid = true;
      fields.add(key);
    });
    if (invalid) {
      json(res, 400, { error: "invalid_request" });
      return true;
    }
    const sessionId = sessionForRoute(ctx, res, formText(form, "sessionId") || undefined);
    if (sessionId === undefined) return true;
    const text = formText(form, "text").trim();
    if (text.length > MAX_TEXT) {
      json(res, 400, { error: "text too long" });
      return true;
    }
    const replyRaw = formText(form, "replyTo").trim();
    const replyTo = replyRaw === "" ? undefined : Number(replyRaw);
    const todoRaw = formText(form, "todo");
    const todo = todoRaw === "" ? undefined : parseTodo(todoRaw);
    if ((replyTo !== undefined && (!Number.isSafeInteger(replyTo) || replyTo <= 0)) ||
        (todoRaw !== "" && !todo)) {
      json(res, 400, { error: "invalid_request" });
      return true;
    }
    const image = formFile(form, "image");
    if (image === null || image.size === 0) {
      json(res, 400, { error: "image required" });
      return true;
    }
    const audio = formFile(form, "audio");
    const audioSize = audio !== null && audio.size > 0 ? audio.size : 0;
    if (image.size + audioSize > MAX_UPLOAD) {
      throw new TooLarge(413, `the file exceeds ${Math.round(MAX_UPLOAD / (1024 * 1024))} MB`);
    }
    const imageMime = (image.type || mediaType(image.name)).toLowerCase();
    if (!imageMime.startsWith("image/")) {
      json(res, 400, { error: "image required" });
      return true;
    }
    const audioMime = audio !== null && audioSize > 0 ? (audio.type || mediaType(audio.name)).toLowerCase() : "";
    if (audioMime !== "" && !audioMime.startsWith("audio/")) {
      json(res, 400, { error: "invalid audio" });
      return true;
    }
    const dir = join(ctx.opts.dataDir ?? "data", "inbox");
    mkdirSync(dir, { recursive: true });
    const stamp = randomBytes(16).toString("hex");
    const imageName = uploadName(image.name || "capture.png", "capture.png");
    const imagePath = join(dir, `${stamp}-${imageName}`);
    writeFileSync(imagePath, Buffer.from(await image.arrayBuffer()), { flush: true });
    const attachments: PushAttachment[] = [{ path: imagePath, mime: imageMime, name: imageName }];
    const media = `/media?path=${encodeURIComponent(imagePath)}`;
    if (audio !== null && audioSize > 0) {
      const audioName = uploadName(audio.name || "voice.wav", "voice.wav");
      const id = randomBytes(16).toString("hex");
      attachments.push({ path: voiceUploadPath(ctx, id, audioName), mime: audioMime, name: audioName });
      acceptVoiceUpload(ctx, id, audioName, text, Buffer.from(await audio.arrayBuffer()), replyTo, todo, sessionId, attachments);
      json(res, 202, { ok: true, path: imagePath, media, attachments });
      return true;
    }
    const body = `[file ${imagePath} (${imageMime})]${text === "" ? "" : ` ${text}`}`;
    const event = enqueueMessage(ctx, body, replyTo, todo, sessionId, attachments);
    json(res, 202, { ok: true, path: imagePath, media, attachments });
    await dispatchUserEvent(ctx, event);
    return true;
  }
  if (method === "POST" && url.pathname === "/upload") {
    const query = UploadQuerySchema.safeParse(Object.fromEntries(url.searchParams));
    if (!query.success || url.searchParams.size !== Object.keys(query.data).length) {
      json(res, 400, { error: "invalid_request" });
      return true;
    }
    const raw = query.data.name ?? "file";
    const name = uploadName(raw, "file");
    const mime = req.headers["content-type"] ?? "application/octet-stream";
    const bytes = await readBytes(
      req,
      mime.toLowerCase().startsWith("audio/") ? MAX_AUDIO_UPLOAD : MAX_UPLOAD,
    );
    if (bytes.length === 0) {
      json(res, 400, { error: "empty file" });
      return true;
    }
    if (ctx.handler === null) {
      json(res, 503, { error: "channel has no agent" });
      return true;
    }
    const caption = (query.data.caption ?? "").trim();
    if (caption.length > MAX_TEXT) {
      json(res, 413, { error: `the message exceeds ${MAX_TEXT} characters` });
      return true;
    }
    const { uploadId, replyTo, sessionId: requestedSession, todo: todoRaw } = query.data;
    const sessionId = sessionForRoute(ctx, res, requestedSession);
    if (sessionId === undefined) return true;
    const todo = todoRaw === undefined ? undefined : parseTodo(todoRaw);
    if (todoRaw !== undefined && !todo) {
      json(res, 400, { error: "invalid_request" });
      return true;
    }
    if (
      uploadId !== undefined &&
      (!UPLOAD_ID.test(uploadId) || !mime.toLowerCase().startsWith("audio/"))
    ) {
      json(res, 400, { error: "invalid audio upload ID" });
      return true;
    }
    const dir = join(ctx.opts.dataDir ?? "data", "inbox");
    mkdirSync(dir, { recursive: true });
    if (mime.toLowerCase().startsWith("audio/")) {
      const path = acceptVoiceUpload(ctx, uploadId ?? query.data.deliveryId ?? randomBytes(16).toString("hex"), name, caption, bytes, replyTo, todo, sessionId);
      json(res, 202, { ok: true, path, media: `/media?path=${encodeURIComponent(path)}` });
      return true;
    }
    const { deliveryId } = query.data;
    const receipt = deliveryId ? {
      deliveryId,
      deliveryHash: createHash("sha256").update(JSON.stringify([sessionId, name, mime, caption, replyTo, todo])).update(bytes).digest("hex"),
    } : undefined;
    const prior = receipt && ctx.queue.userUpload("delivery:" + receipt.deliveryId);
    if (prior) {
      const path = readUserAttachment(prior.text)?.attachment.path;
      if (path && prior.deliveryHash === receipt?.deliveryHash) {
        json(res, 202, { ok: true, path, media: `/media?path=${encodeURIComponent(path)}` });
      } else json(res, 409, { error: "delivery_id_conflict" });
      return true;
    }
    const path = join(dir, `${randomBytes(16).toString("hex")}-${name}`);
    writeFileSync(path, bytes, { flush: true });
    // The path the phone can reopen to see the image it just sent.
    const media = `/media?path=${encodeURIComponent(path)}`;
    const text = `[file ${path} (${mime})]${caption === "" ? "" : ` ${caption}`}`;
    const event = enqueueMessage(ctx, text, replyTo, todo, sessionId, undefined, receipt);
    json(res, 202, { ok: true, path, media });
    await dispatchUserEvent(ctx, event);
    return true;
  }
  if (method === "GET" && url.pathname === "/media") {
    const inbox = resolve(ctx.opts.dataDir ?? "data", "inbox");
    const path = resolve(url.searchParams.get("path") ?? "");
    if (path !== inbox && !path.startsWith(inbox + sep)) {
      json(res, 403, { error: "outside the inbox" });
      return true;
    }
    const file = await open(path).catch(() => undefined);
    const info = await file?.stat();
    if (!file || !info?.isFile()) {
      await file?.close();
      json(res, 404, { error: "not found" });
      return true;
    }
    res.writeHead(200, {
      "content-type": mediaType(path),
      "content-length": String(info.size),
      "cache-control": "private, max-age=3600",
    });
    // The client leaving midway is normal; either end failing closes the file and the response.
    await pipeline(file.createReadStream(), res).catch(() => undefined);
    return true;
  }
  if (method === "GET" && url.pathname === "/todos") {
    const { items } = await loadTodoItems(ctx.opts.dataDir ?? "data");
    const active = listTodoItems(items, url.searchParams.get("due") ?? undefined);
    json(res, 200, {
      items: active.map(({ id, title, content, due, sessionId }) => ({
        id,
        title,
        ...(content === undefined ? {} : { content }),
        due,
        ...(sessionId === undefined ? {} : { sessionId }),
      })),
    });
    return true;
  }
  return false;
}

