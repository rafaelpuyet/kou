import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CreateSessionRequestSchema,
  DeleteSessionRequestSchema,
  ReadSessionRequestSchema,
  RenameSessionRequestSchema,
  SetSessionProfileRequestSchema,
  type LastMessage,
} from "@kou/protocol";
import { deleteChat, listDeletedChats, purgeChat, restoreChat } from "../../trash/deleted-chats.js";
import {
  SessionError,
  type SessionInfo,
  createSession,
  listSessions,
  renameSession,
  setSessionProfile,
} from "../../session/sessions.js";
import type { PushChannelContext } from "./context.js";
import { restoreUserAttachments } from "./events.js";
import { json, readJson, validate } from "./http.js";
import { profileIdFor } from "./live-config.js";
import { sessionsChanged } from "./messages.js";
import { markRead } from "./read-state.js";
import { sessionOf } from "./session.js";

const PREVIEW_CHARS = 200;

function lastMessage(ctx: PushChannelContext, id: string, defaultId: string): LastMessage | undefined {
  const found = ctx.queue.lastMessage(id, defaultId);
  if (found === undefined) return undefined;
  const event = restoreUserAttachments(found);
  if (event.kind !== "user" && event.kind !== "message") return undefined;
  const attachment = event.attachments?.[0] ?? event.attachment;
  return {
    id: event.id,
    role: event.kind === "user" ? "user" : "assistant",
    text: [...event.text.trim().slice(0, PREVIEW_CHARS * 2)].slice(0, PREVIEW_CHARS).join(""),
    at: new Date(event.at).toISOString(),
    ...(attachment !== undefined ? { attachment: { mime: attachment.mime, name: attachment.name } } : {}),
  };
}

/** Sessions no client has marked yet omit the count, so each client keeps its own. */
function withActivity(ctx: PushChannelContext, sessions: SessionInfo[]) {
  const defaultId = sessionOf(ctx, undefined);
  return sessions.map((session) => {
    const { through, unread } = ctx.queue.readState(session.id, defaultId);
    const last = lastMessage(ctx, session.id, defaultId);
    return { ...session, ...(through === undefined ? {} : { unread }), ...(last === undefined ? {} : { lastMessage: last }) };
  });
}

export async function handleSessionRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "GET" && (url.pathname === "/sessions" || url.pathname === "/sessions/deleted")) {
    const dataDir = ctx.opts.dataDir;
    if (dataDir === undefined) {
      json(res, 503, { error: "sessions unavailable" });
      return true;
    }
    json(res, 200, { sessions: url.pathname === "/sessions" ? withActivity(ctx, listSessions(dataDir)) : listDeletedChats(dataDir) });
    return true;
  }
  if (
    method === "POST" &&
    ["/sessions", "/sessions/read", "/sessions/rename", "/sessions/delete", "/sessions/restore", "/sessions/purge", "/sessions/profile"].includes(url.pathname)
  ) {
    const dataDir = ctx.opts.dataDir;
    if (dataDir === undefined) {
      json(res, 503, { error: "sessions unavailable" });
      return true;
    }
    const body = await readJson(req, res);
    if (body === undefined) return true;
    try {
      if (url.pathname === "/sessions") {
        const input = validate(res, CreateSessionRequestSchema, body);
        if (!input) return true;
        const session = createSession(dataDir, input.name);
        await ctx.opts.onSessionsChanged?.();
        sessionsChanged(ctx);
        json(res, 201, { session });
        return true;
      }
      if (url.pathname === "/sessions/read") {
        const input = validate(res, ReadSessionRequestSchema, body);
        if (!input) return true;
        json(res, 200, { unread: markRead(ctx, input.id, input.through) });
        return true;
      }
      if (url.pathname === "/sessions/rename") {
        const input = validate(res, RenameSessionRequestSchema, body);
        if (!input) return true;
        const session = renameSession(dataDir, input.id, input.name);
        await ctx.opts.onSessionsChanged?.();
        sessionsChanged(ctx);
        json(res, 200, { session });
        return true;
      }
      if (url.pathname === "/sessions/profile") {
        const input = validate(res, SetSessionProfileRequestSchema, body);
        if (!input) return true;
        const profile = profileIdFor(ctx, input.profile);
        if (profile === undefined) {
          json(res, 400, { error: "unknown_model_profile" });
          return true;
        }
        const session = setSessionProfile(dataDir, input.id, profile);
        await ctx.opts.onSessionsChanged?.();
        sessionsChanged(ctx);
        json(res, 200, { session });
        return true;
      }
      const input = validate(res, DeleteSessionRequestSchema, body);
      if (!input) return true;
      const { id } = input;
      if (url.pathname === "/sessions/purge") {
        await purgeChat(dataDir, id);
        sessionsChanged(ctx);
        json(res, 200, { purged: id });
        return true;
      }
      if (url.pathname === "/sessions/restore") {
        const profiles = ctx.opts.modelProfiles?.list();
        const session = await restoreChat(dataDir, id, (profile) => profiles === undefined || Object.hasOwn(profiles, profile));
        await ctx.opts.onSessionsChanged?.();
        sessionsChanged(ctx);
        json(res, 200, { session });
        return true;
      }
      const result = await deleteChat(dataDir, id, ctx.opts.stopSession);
      await ctx.opts.onSessionsChanged?.();
      sessionsChanged(ctx);
      json(res, 200, { deleted: result.deleted, defaultId: result.defaultId });
      return true;
    } catch (err) {
      if (err instanceof SessionError) {
        const status =
          err.code === "invalid_name"
            ? 400
            : err.code === "duplicate_name" || err.code === "last_session"
              ? 409
              : 404;
        json(res, status, { error: err.code });
        return true;
      }
      throw err;
    }
  }
  return false;
}

