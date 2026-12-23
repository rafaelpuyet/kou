import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ConnectorImportRequestSchema,
  CreateSessionRequestSchema,
  DeleteSessionRequestSchema,
  ReadSessionRequestSchema,
  RenameSessionRequestSchema,
  SetRoutineProfileRequestSchema,
  SetSessionProfileRequestSchema,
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
import { findModelProfileId } from "../../llm/model-profiles.js";
import type { PushChannelContext } from "./context.js";
import { json, readBody, readRequest } from "./http.js";
import { sessionsChanged } from "./messages.js";
import { markRead } from "./read-state.js";
import { sessionOf } from "./session.js";

/** Sessions no client has marked yet omit the count, so each client keeps its own. */
function withUnread(ctx: PushChannelContext, sessions: SessionInfo[]) {
  const defaultId = sessionOf(ctx, undefined);
  return sessions.map((session) => {
    const { through, unread } = ctx.queue.readState(session.id, defaultId);
    return through === undefined ? session : { ...session, unread };
  });
}

/** Canonical id of a profile given by id or name; "" clears the choice and undefined is unknown. */
function profileIdFor(ctx: PushChannelContext, input: string): string | undefined {
  const wanted = input.trim();
  const profiles = ctx.opts.modelProfiles?.list();
  return wanted === "" || profiles === undefined ? wanted : findModelProfileId(profiles, wanted);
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
    json(res, 200, { sessions: url.pathname === "/sessions" ? withUnread(ctx, listSessions(dataDir)) : listDeletedChats(dataDir) });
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
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    try {
      if (url.pathname === "/sessions") {
        const parsed = CreateSessionRequestSchema.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { error: "invalid_request" });
          return true;
        }
        const session = createSession(dataDir, parsed.data.name);
        await ctx.opts.onSessionsChanged?.();
        sessionsChanged(ctx, );
        json(res, 201, { session });
        return true;
      }
      if (url.pathname === "/sessions/read") {
        const parsed = ReadSessionRequestSchema.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { error: "invalid_request" });
          return true;
        }
        json(res, 200, { unread: markRead(ctx, parsed.data.id, parsed.data.through) });
        return true;
      }
      if (url.pathname === "/sessions/rename") {
        const parsed = RenameSessionRequestSchema.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { error: "invalid_request" });
          return true;
        }
        const session = renameSession(dataDir, parsed.data.id, parsed.data.name);
        await ctx.opts.onSessionsChanged?.();
        sessionsChanged(ctx, );
        json(res, 200, { session });
        return true;
      }
      if (url.pathname === "/sessions/profile") {
        const parsed = SetSessionProfileRequestSchema.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { error: "invalid_request" });
          return true;
        }
        const profile = profileIdFor(ctx, parsed.data.profile);
        if (profile === undefined) {
          json(res, 400, { error: "unknown_model_profile" });
          return true;
        }
        const session = setSessionProfile(dataDir, parsed.data.id, profile);
        await ctx.opts.onSessionsChanged?.();
        sessionsChanged(ctx, );
        json(res, 200, { session });
        return true;
      }
      const parsed = DeleteSessionRequestSchema.safeParse(body);
      if (!parsed.success) {
        json(res, 400, { error: "invalid_request" });
        return true;
      }
      const { id } = parsed.data;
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
      sessionsChanged(ctx, );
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
  if (method === "GET" && url.pathname === "/routines") {
    const routines = ctx.opts.routines === undefined ? [] : await ctx.opts.routines();
    json(res, 200, { routines });
    return true;
  }
  if (method === "POST" && url.pathname === "/routines/profile") {
    const { routines, setRoutineProfile } = ctx.opts;
    if (routines === undefined || setRoutineProfile === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, SetRoutineProfileRequestSchema);
    if (!body) return true;
    const profile = profileIdFor(ctx, body.profile);
    if (profile === undefined) json(res, 400, { error: "unknown_model_profile" });
    else if (!(await setRoutineProfile(body.id, profile))) json(res, 404, { error: "routine_not_found" });
    else json(res, 200, { routines: await routines() });
    return true;
  }
  if (method === "GET" && url.pathname === "/connectors") {
    const connectors = ctx.opts.connectors;
    if (connectors === undefined) {
      json(res, 200, { connectors: [] });
      return true;
    }
    // Without `detect=1` only what is read is declared: that is consent, and it does not touch disk.
    if (url.searchParams.get("detect") !== "1") {
      json(res, 200, { connectors: connectors.declare() });
      return true;
    }
    try {
      json(res, 200, { connectors: await connectors.detect() });
    } catch {
      json(res, 200, { connectors: [] });
    }
    return true;
  }
  // The imported credential stays on the server: only nonsecret provider metadata travels back.
  if (method === "POST" && url.pathname === "/connectors/import") {
    const connectors = ctx.opts.connectors;
    if (connectors === undefined) {
      json(res, 404, { error: "not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, ConnectorImportRequestSchema);
    if (!body) return true;
    const { connector, source } = body;
    if (connector === "" || source === "") {
      json(res, 400, { error: "missing connector or source" });
      return true;
    }
    try {
      const credential = await connectors.extract(connector, source);
      // It is probed with a model before delivering anything: existing is not the same as working.
      const test = connectors.test === undefined ? undefined : await connectors.test(credential);
      res.setHeader("cache-control", "no-store");
      json(res, 200, {
        provider: credential.provider,
        baseURL: credential.baseURL,
        api: credential.api,
        apiKeyEnv: credential.apiKeyEnv,
        apiKey: "",
        models: credential.models,
        ...(test === undefined
          ? {}
          : {
              test: {
                ok: test.ok,
                model: test.model,
                ms: test.ms,
                ...(test.ok ? {} : { error: "test_failed" }),
              },
            }),
      });
    } catch {
      json(res, 400, { error: "import_failed" });
    }
    return true;
  }
  return false;
}

