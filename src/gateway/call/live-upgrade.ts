import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { WebSocket, WebSocketServer } from "ws";
import { upgradeUrl } from "../live-socket.js";
import type { CallClient } from "./live-call.js";
import type { LiveCallOptions } from "./live-types.js";

interface CallDesk {
  busy: (device: string) => boolean;
  /** Takes the device back to its open call. */
  resume: (id: string, device: string) => ((ws: WebSocket) => void) | undefined;
}

/** Authenticates `/call/live`, admits one caller at a time and settles which call it joins. */
export function acceptCallUpgrades(server: Server, wss: WebSocketServer, opts: LiveCallOptions, desk: CallDesk): void {
  server.on("upgrade", (req, socket, head) => {
    const url = upgradeUrl(req);
    if (url?.pathname !== "/call/live") return;
    const refuse = (status: string): void => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    const header = req.headers.authorization ?? "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const ticket = (url.searchParams.get("ticket") ?? "").trim();
    const token =
      bearer !== "" ? bearer : ticket !== "" && opts.consumeTicket !== undefined ? opts.consumeTicket(ticket) : "";
    const device = token === null || token === "" ? undefined : opts.devices.auth(token)?.id;
    if (device === undefined) return refuse("401 Unauthorized");
    const resumed = url.searchParams.get("resume");
    if (resumed !== null) {
      const back = desk.resume(resumed, device);
      if (back === undefined) return refuse("410 Gone");
      wss.handleUpgrade(req, socket, head, back);
      return;
    }
    if (desk.busy(device)) return refuse("409 Conflict");
    const id = url.searchParams.get("id");
    if (id === null ? opts.isRingingAny?.() === true : opts.isRinging?.(id) !== true) return refuse("409 Conflict");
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
      const client: CallClient = { device, resumable: url.searchParams.get("resumable") === "1" };
      if (call === undefined) ws.close(1008, "Call already taken");
      else wss.emit("connection", ws, call, client);
    });
  });
}
