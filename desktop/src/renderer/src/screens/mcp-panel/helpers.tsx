import { useI18n } from "../../i18n";
import type { MessageKey } from "../../i18n";
import type { McpAccess, McpAddInput } from "../../../../shared/types";

export type Notice = { tone: "status" | "error"; key: MessageKey; name?: string };
export type AccessEditor = {
  name: string;
  loading: boolean;
  saving: boolean;
  error: MessageKey | null;
  access: McpAccess | null;
};
export type ToolChoice = "inherit" | "ask" | "deny";
export const POLL_MS = 10000,
  LOADING_MS = 2500,
  STEP_MS = 1000;
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validUrl(value: string): boolean {
  if (/[?#]/.test(value)) return false;
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) && !!u.hostname && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

export function errorKey(error: unknown): MessageKey {
  const rec = typeof error === "object" && error !== null ? error : null;
  const code = rec && "code" in rec && typeof rec.code === "string" ? rec.code : "";
  const msg =
    error instanceof Error
      ? error.message
      : rec && "message" in rec && typeof rec.message === "string"
        ? rec.message
        : "";
  const text = `${code} ${msg}`.toLowerCase();
  if (/duplicate|already|exists/.test(text)) return "mcp.error.duplicate";
  if (text.includes("manifest")) return "mcp.error.manifest";
  if (/unavailable|unsupported|not available/.test(text)) return "mcp.error.unavailable";
  if (/invalid|url|command|name|argument/.test(text)) return "mcp.error.invalid";
  return "mcp.error.failed";
}

export function accessErrorKey(error: unknown): MessageKey {
  const key = errorKey(error);
  return key === "mcp.error.unavailable" ? key : "mcp.accessError";
}

export function parseAccess(value: McpAccess | null | undefined): McpAccess {
  const tools: McpAccess["tools"] = {};
  const rawTools = value?.tools;
  if (rawTools && typeof rawTools === "object") {
    for (const [key, rule] of Object.entries(rawTools)) {
      if (rule === "ask" || rule === "deny") tools[key] = rule;
    }
  }
  return { readOnly: value?.readOnly === true, ask: value?.ask === true, tools };
}

export function AccessOptions({
  readOnly,
  ask,
  disabled,
  onReadOnly,
  onAsk,
}: {
  readOnly: boolean;
  ask: boolean;
  disabled?: boolean;
  onReadOnly: (value: boolean) => void;
  onAsk: (value: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="mcp-access-options">
      <label className="mcp-check">
        <input
          type="checkbox"
          checked={readOnly}
          disabled={disabled}
          onChange={(event) => onReadOnly(event.target.checked)}
        />
        <span>{t("mcp.accessReadOnly")}</span>
      </label>
      <p className="mcp-field-hint mcp-check-hint">{t("mcp.accessReadOnlyHint")}</p>
      <label className="mcp-check">
        <input
          type="checkbox"
          checked={ask}
          disabled={disabled}
          onChange={(event) => onAsk(event.target.checked)}
        />
        <span>{t("mcp.accessAsk")}</span>
      </label>
    </div>
  );
}

export function buildMcpPayload(
  data: FormData,
  mode: "http" | "command",
  addReadOnly: boolean,
  addAsk: boolean,
  existingNames: Set<string>,
): { payload: McpAddInput } | { error: MessageKey } {
  const field = (key: string) => String(data.get(key) ?? "").trim();
  const name = field("name");
  if (!NAME_RE.test(name)) return { error: "mcp.error.invalid" };
  if (existingNames.has(name.toLowerCase())) return { error: "mcp.error.duplicate" };
  const access: McpAccess | null =
    addReadOnly || addAsk ? { readOnly: addReadOnly, ask: addAsk, tools: {} } : null;
  if (mode === "http") {
    const url = field("url");
    if (!validUrl(url)) return { error: "mcp.error.invalidUrl" };
    return { payload: { name, url, ...(access ? { access } : {}) } };
  }
  const command = field("command");
  if (!command) return { error: "mcp.error.invalid" };
  return {
    payload: {
      name,
      command,
      args: field("args")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
      ...(access ? { access } : {}),
    },
  };
}
