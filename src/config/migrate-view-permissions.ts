// One-time migration of the retired `view` tool permission to `widget`. Runs before schema
// parsing, keeps a `.bak` copy and rewrites kou.config.json atomically. When both rules exist,
// `widget` keeps precedence per action, matching the old runtime merge.
import { copyFileSync, existsSync } from "node:fs";
import { writeFileAtomicSync } from "../atomic.js";
import { log } from "../logger.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeViewRule(legacy: unknown, current: unknown): unknown {
  if (typeof current !== "string" && !isRecord(current)) {
    return typeof legacy === "string" || isRecord(legacy) ? legacy : current;
  }
  if (typeof current === "string") return current;
  if (typeof legacy === "string") return { "*": legacy, ...current };
  if (isRecord(legacy)) return { ...legacy, ...current };
  return current;
}

export function needsViewPermissionMigration(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const permissions = raw["permissions"];
  if (!isRecord(permissions)) return false;
  const tools = permissions["tools"];
  return isRecord(tools) && Object.hasOwn(tools, "view");
}

export function migrateLegacyViewPermissions(raw: JsonRecord, configPath: string): JsonRecord {
  const permissions = raw["permissions"] as JsonRecord;
  const tools = permissions["tools"] as JsonRecord;
  const { view, ...rest } = tools;
  const nextTools: JsonRecord = { ...rest };
  nextTools["widget"] = Object.hasOwn(tools, "widget") ? mergeViewRule(view, tools["widget"]) : view;
  const next: JsonRecord = {
    ...raw,
    permissions: { ...permissions, tools: nextTools },
  };
  try {
    if (existsSync(configPath)) copyFileSync(configPath, `${configPath}.bak`);
    writeFileAtomicSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
    log.info(`[config] migrated legacy view permission to widget in ${configPath}`);
  } catch (err) {
    log.warn(
      `[config] could not persist view permission migration (${err instanceof Error ? err.message : String(err)}); using it in memory`,
    );
  }
  return next;
}
