// Centralized logger: levels + secret redaction + optional rotating file.
// Level from LOG_LEVEL (error|warn|info|debug; default "info"). Every line is redacted
// before it reaches stdout, stderr, or disk — secrets never land in logs.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { env } from "./env.js";

type LogLevel = "error" | "warn" | "info" | "debug";
const ORDER: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

function resolveLevel(): LogLevel {
  const v = env.logLevel;
  return v === "error" || v === "warn" || v === "info" || v === "debug" ? v : "info";
}

let levelNum = ORDER[resolveLevel()];

/** Secret-like patterns stripped from every line before output. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/g,
  /\bgsk_[A-Za-z0-9]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bghp_[A-Za-z0-9]{20,}\b/g, // GitHub personal access token
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /(["']?(?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*)["']?[^\s"',;}]{8,}["']?/gi,
];

/** Too broad for the screen: it can take the real host for a credential. */
const URL_CREDENTIALS = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/** Only for what the owner reads on screen to decide: addresses and URLs stay, other secrets do not. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out;
}

export function redact(text: string): string {
  return redactSecrets(text.replace(URL_CREDENTIALS, "[REDACTED]")).replace(EMAIL, "[REDACTED]");
}

function safeStringify(v: unknown): string {
  if (v instanceof Error) return v.stack ?? v.message;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function fmt(args: readonly unknown[]): string {
  return redact(args.map((a) => (typeof a === "string" ? a : safeStringify(a))).join(" "));
}

let filePath: string | null = null;
const MAX_BYTES = 5 * 1024 * 1024;

/** Wires the rotating file sink (`<dataDir>/logs/agent.log`) and/or overrides the level. */
export function configureLogging(opts: { dataDir?: string; file?: string; level?: LogLevel }): void {
  if (opts.level !== undefined) levelNum = ORDER[opts.level];
  if (opts.file !== undefined) filePath = opts.file;
  else if (opts.dataDir !== undefined) filePath = join(opts.dataDir, "logs", "agent.log");
  if (filePath !== null) {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
    } catch {
      // best-effort: without the dir we log to console only
    }
  }
}

function write(level: LogLevel, args: readonly unknown[]): void {
  if (ORDER[level] > levelNum) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${fmt(args)}`;
  const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
  stream.write(`${line}\n`);
  if (filePath !== null) {
    try {
      const st = statSync(filePath, { throwIfNoEntry: false });
      if (st !== undefined && st.size > MAX_BYTES) renameSync(filePath, `${filePath}.1`);
      appendFileSync(filePath, `${line}\n`);
    } catch {
      // best-effort: a logging failure never breaks the turn
    }
  }
}

export const log = {
  error: (...a: unknown[]): void => write("error", a),
  warn: (...a: unknown[]): void => write("warn", a),
  info: (...a: unknown[]): void => write("info", a),
  debug: (...a: unknown[]): void => write("debug", a),
};
