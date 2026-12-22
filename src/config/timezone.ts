import { processEnv } from "../env.js";

/** The single timezone source: env `KOU_TZ` > config `timezone` > env `TZ` > "" (system default);
 *  `composeApp` applies it to process.env.TZ so routines and `date` speak the user's local time. */
export function resolveTimezone(configTimezone = "", env: NodeJS.ProcessEnv = processEnv()): string {
  const kou = (env["KOU_TZ"] ?? "").trim();
  if (kou !== "") return kou;
  const cfg = (configTimezone ?? "").trim();
  if (cfg !== "") return cfg;
  const tz = (env["TZ"] ?? "").trim();
  return tz;
}
