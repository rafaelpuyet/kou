import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";
import { log } from "../../logger.js";
import { writeFileAtomicSync } from "../../atomic.js";
import type { BrowserHandoffHub } from "../../tools/browser/browser-handoff.js";
import type { Incoming } from "../channel.js";
import { dropWhenSilent, guardUpgrades, upgradeUrl } from "../live-socket.js";
import type { PushChannelContext } from "./context.js";
import { json, TooLarge } from "./http.js";
import { consumeTicket } from "./auth.js";
import { restorePrompts } from "./approvals.js";
import { attachLive, restoreCallHistory } from "./call.js";
import { announcePairing, startTunnel } from "./pairing.js";
import { hostAdminTokenPath } from "./devices.js";
import { sessionOf } from "./session.js";
import { remoteAccessEnabled } from "./tunnel.js";
import { route } from "./route.js";
import { seedHistory } from "./seed.js";
import { checkpointedMessages, dispatchUserEvent } from "./messages.js";
import { resumeVoiceUploads } from "./voice-uploads.js";

export function configureBrowserHandoff(ctx: PushChannelContext, hub: BrowserHandoffHub): void {
  ctx.browserHub = hub;
  hub.setPublisher({
    open: (handoffId, message, expiresAt, sessionId) => {
      const resolved = sessionOf(ctx, sessionId);
      const event = ctx.queue.push({
        kind: "handoff",
        sessionId: resolved,
        handoffId,
        message,
        expiresAt,
      });
      void ctx.notify?.notify(message, event.id, "handoff", {
        sessionId: resolved,
        handoffId,
        expiresAt,
      });
      return event.id;
    },
    close: (handoffId, status, sessionId) => {
      const resolved = sessionOf(ctx, sessionId);
      const event = ctx.queue.push({
        kind: "handoff-done",
        sessionId: resolved,
        handoffId,
        status,
      });
      void ctx.notify?.notify("Browser control finished", event.id, "handoff-done", {
        sessionId: resolved,
        handoffId,
        status,
      });
    },
  });
  attachBrowserLive(ctx, );
}

export function attachBrowserLive(ctx: PushChannelContext): void {
  const hub = ctx.browserHub;
  const server = ctx.server;
  if (hub === undefined || server === null || ctx.browserLiveAttached) return;
  ctx.browserLiveAttached = true;
  const wss = new WebSocketServer({ noServer: true });
  ctx.browserLive = wss;
  server.on("upgrade", (req, socket, head) => {
    const url = upgradeUrl(req);
    if (url?.pathname !== "/browser/live") return;
    const header = req.headers.authorization ?? "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const ticket = (url.searchParams.get("ticket") ?? "").trim();
    const token = bearer !== "" ? bearer : ticket !== "" ? consumeTicket(ctx, ticket, "browser-live") : "";
    if (token === null || token === "" || ctx.devices.auth(token) === null) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const id = (url.searchParams.get("id") ?? "").trim();
    if (id === "") {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      dropWhenSilent(ws);
      void hub.accept(ws, id);
    });
  });
}

/** `/upload` carries its caption in the URL, where MAX_TEXT characters can take nine bytes each. */
const MAX_HEADER_BYTES = 512 * 1024;

export async function listen(ctx: PushChannelContext): Promise<number> {
  if (ctx.server !== null) return ctx.bound;
  await restorePrompts(ctx, );
  // Encoding a long recording must not delay the start.
  ctx.restoringCalls = restoreCallHistory(ctx);
  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    void route(ctx, req, res).catch((err: unknown) => {
      if (err instanceof TooLarge) {
        if (!res.headersSent) json(res, err.status, { error: err.message });
        return;
      }
      log.warn(
        `[push] ${req.method ?? "?"} ${req.url ?? "?"} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!res.headersSent) json(res, 500, { error: "internal" });
    });
  });
  guardUpgrades(server, (path) =>
    (path === "/call/live" && ctx.live !== null) || (path === "/browser/live" && ctx.browserLive !== null));
  await new Promise<void>((resolve) =>
    server.listen(ctx.opts.port ?? 8788, ctx.opts.host ?? "0.0.0.0", resolve),
  );
  const address = server.address();
  ctx.bound =
    typeof address === "object" && address !== null ? address.port : (ctx.opts.port ?? 8788);
  ctx.server = server;
  ctx.hostToken = randomBytes(32).toString("hex");
  if (ctx.opts.dataDir !== undefined) {
    try {
      const tokenPath = hostAdminTokenPath(ctx.opts.dataDir);
      mkdirSync(dirname(tokenPath), { recursive: true });
      writeFileAtomicSync(tokenPath, `${ctx.hostToken}\n`, 0o600);
    } catch (error) {
      log.warn(
        `[push] could not persist the local admin token: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  attachLive(ctx, );
  attachBrowserLive(ctx, );
  log.info(`[push] listening on ${ctx.opts.host ?? "0.0.0.0"}:${ctx.bound}`);
  setImmediate(() => {
    if (ctx.server === server) seedHistory(ctx, );
  });
  return ctx.bound;
}

export function receive(ctx: PushChannelContext, handler: (incoming: Incoming) => Promise<void>): void {
  ctx.handler = handler;
  if (ctx.lifecycle !== undefined) return;
  ctx.lifecycle = new AbortController();
  const { signal } = ctx.lifecycle;
  void start(ctx, signal).catch((error: unknown) => {
    if (!signal.aborted) log.error("[push] Could not start the phone channel:", error);
  });
}

export async function start(ctx: PushChannelContext, signal: AbortSignal): Promise<void> {
  await listen(ctx, );
  if (signal.aborted) return;
  const waiting = ctx.queue.pending().filter((event) => event.kind === "user");
  if (waiting.length > 0) {
    // A checkpoint may have committed just before publishing the turn start.
    const resumed = checkpointedMessages(ctx);
    for (const event of waiting) {
      if (resumed.has(`push-${event.id}`)) ctx.queue.dispatched(event.id);
      else void dispatchUserEvent(ctx, event).catch((err: unknown) => log.error("[push] message recovery failed", err));
    }
  }
  resumeVoiceUploads(ctx, );
  // The code is announced right away: on the same machine pairing goes over loopback and has no
  // reason to wait for OpenTunnel to get a public address. The tunnel arrives later and
  // adds a code with URL for the phone, in the background.
  announcePairing(ctx, );
  if (ctx.tunnelEnabled) startTunnel(ctx, );
}

export function stop(ctx: PushChannelContext): Promise<void> {
  ctx.handler = null;
  if (ctx.pairRenew !== undefined) clearTimeout(ctx.pairRenew);
  ctx.pairRenew = undefined;
  ctx.lifecycle?.abort();
  ctx.lifecycle = undefined;
  ctx.tunnelAbort?.abort();
  ctx.tunnelAbort = undefined;
  ctx.tunnelEnabled = remoteAccessEnabled(ctx.opts);
  ctx.publicUrl = ctx.opts.publicUrl;
  for (const entry of ctx.approvals.values()) entry.finish("interrupted", true);
  ctx.calls.stop();
  const closed = ctx.live?.drain() ?? Promise.resolve();
  ctx.live = null;
  ctx.browserHub?.cancelActive();
  for (const socket of ctx.browserLive?.clients ?? []) socket.terminate();
  ctx.browserLive?.close();
  ctx.browserLive = null;
  ctx.browserLiveAttached = false;
  // A pending request must not hold the process: closing the server waits for the
  // last connection to end, and the phone may be waiting for minutes.
  ctx.server?.closeAllConnections();
  ctx.server?.close();
  ctx.server = null;
  ctx.hostToken = undefined;
  if (ctx.opts.dataDir !== undefined) {
    rmSync(hostAdminTokenPath(ctx.opts.dataDir), { force: true });
  }
  return Promise.all([closed, ctx.restoringCalls]).then(() => undefined);
}

