import type { IncomingMessage, Server } from "node:http";
import type { WebSocket } from "ws";

const PING_MS = 15_000;

export function upgradeUrl(req: IncomingMessage): URL | null {
  return URL.parse(req.url ?? "/", "http://localhost");
}

/** Node leaves upgrade sockets without an error listener and never closes the ones nobody takes. */
export function guardUpgrades(server: Server, serves: (path: string) => boolean): void {
  server.on("upgrade", (req, socket) => {
    socket.on("error", () => socket.destroy());
    const url = upgradeUrl(req);
    if (url !== null && serves(url.pathname)) return;
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });
}

/** A client that vanishes without closing emits no `close`; an unanswered ping ends its socket. */
export function dropWhenSilent(ws: WebSocket, everyMs = PING_MS): void {
  let alive = true;
  const heard = (): void => { alive = true; };
  ws.on("pong", heard);
  ws.on("message", heard);
  const timer = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, everyMs);
  ws.once("close", () => clearInterval(timer));
}
