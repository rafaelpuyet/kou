import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "./storage";

/** Default server config for a fresh desktop install (phone channel on 8788, public tunnel off). */
export const DEFAULT_SERVER_CONFIG = {
  gateway: { channels: ["push"], push: { port: 8788, openTunnel: false } },
};

/** Writes the default config next to the server data folder when the install has none yet. */
export function ensureServerConfig(serverRoot: string): void {
  const file = join(serverRoot, "kou.config.json");
  if (existsSync(file)) return;
  writeJsonFile(file, DEFAULT_SERVER_CONFIG);
}
