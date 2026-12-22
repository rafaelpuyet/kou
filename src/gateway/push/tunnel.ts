import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomicSync } from "../../atomic.js";
import { log } from "../../logger.js";
import { readJsonObject, readJsonObjectToUpdate } from "../../storage/json-object.js";
import type { PushOptions } from "./options.js";

const TUNNEL_CLIENT_DELAY_MS = 4_000;

function choicePath(dataDir: string): string {
  return join(dataDir, "push", "remote-access.json");
}

/** The person's saved choice wins over the configured default; an unreadable one counts as off. */
export function remoteAccessEnabled({ dataDir, openTunnel, publicUrl }: Pick<PushOptions, "dataDir" | "openTunnel" | "publicUrl">): boolean {
  if (publicUrl !== undefined) return false;
  const saved = dataDir === undefined ? {} : readJsonObject(choicePath(dataDir));
  if (saved === undefined) return false;
  return (Object.hasOwn(saved, "enabled") ? saved["enabled"] : openTunnel) === true;
}

export function saveRemoteAccess(dataDir: string, enabled: boolean): void {
  const path = choicePath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomicSync(path, JSON.stringify({ ...readJsonObjectToUpdate(path), enabled }));
}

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
