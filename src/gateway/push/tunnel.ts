import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { log } from "../../logger.js";

const TUNNEL_CLIENT_DELAY_MS = 4_000;

export async function runOpenTunnel(
  dataDir: string,
  port: number,
  signal: AbortSignal,
  ready: (url: string) => void,
): Promise<void> {
  await delay(TUNNEL_CLIENT_DELAY_MS, undefined, { signal, ref: false }).catch(() => undefined);
  if (signal.aborted) return;
  const { create, OpenTunnelStorage } = await import("@opentunnel/client");
  if (signal.aborted) return;
  const store = OpenTunnelStorage.xdg({ env: { XDG_DATA_HOME: resolve(dataDir, "push") } });
  const client = create({ store });
  const routes = { "@": `127.0.0.1:${port}` };
  try {
    while (!signal.aborted) {
      try {
        const connection = await client.tunnel.connect({ routes, signal });
        ready(`https://${connection.tunnel.hostname}`);
        await connection.closed;
      } catch {
        if (!signal.aborted) log.warn("[push] OpenTunnel is unavailable. Retrying in 30 seconds.");
      }
      await delay(30_000, undefined, { signal, ref: false }).catch(() => undefined);
    }
  } finally {
    await client.dispose();
  }
}
