import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { WebSocketServer } from "ws";
import { upgradeUrl } from "../live-socket.js";
import type { LiveCallOptions } from "./live-types.js";

/** Authenticates `/call/live`, admits one caller at a time and settles which call it joins. */
export function acceptCallUpgrades(server: Server, wss: WebSocketServer, opts: LiveCallOptions): void {
  server.on("upgrade", (req, socket, head) => {
    const url = upgradeUrl(req);
    if (url?.pathname !== "/call/live") return;
    const header = req.headers.authorization ?? "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const ticket = (url.searchParams.get("ticket") ?? "").trim();
    const token =
      bearer !== "" ? bearer : ticket !== "" && opts.consumeTicket !== undefined ? opts.consumeTicket(ticket) : "";
    if (token === null || token === "" || opts.devices.auth(token) === null) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (wss.clients.size > 0) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
      return;
    }
    const id = url.searchParams.get("id");
    if (id !== null && opts.isRinging?.(id) !== true) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
      return;
    }
    if (id === null && opts.isRingingAny?.() === true) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
      return;
    }
    let requestedSession: string | undefined;
    try {
      const rawSession = (url.searchParams.get("sessionId") ?? "").trim();
      requestedSession = rawSession === "" ? opts.resolveSession?.() : opts.resolveSession?.(rawSession);
    } catch {
      requestedSession = undefined;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const call = id === null
        ? { id: `call-${randomUUID()}`, initiator: "user", ...(requestedSession !== undefined ? { chatSessionId: requestedSession } : {}) }
        : opts.accept?.(id);
      if (call !== undefined && call.chatSessionId === undefined && requestedSession !== undefined) {
        call.chatSessionId = requestedSession;
      }
      if (call === undefined) ws.close(1008, "Call already taken");
      else wss.emit("connection", ws, call);
    });
  });
}
