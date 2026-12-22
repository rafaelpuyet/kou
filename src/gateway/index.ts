// Gateway: barrel + channels allowlist from kou.config.json. The typed loadConfig does not know
// `gateway`, so the raw JSON is read here (tolerant, never throws).
import { log } from "../logger.js";
import { env } from "../env.js";
import { readRawConfigSync } from "../app/config.js";
import type { Channel } from "./channel.js";
import { DEFAULT_QUESTION_TIMEOUT_MS } from "./gateway.js";
import { createPushChannel } from "./push/channel.js";
import type { PushOptions } from "./push/channel.js";

export type { Channel, Incoming, Outgoing, ProgressEvent } from "./channel.js";
export { Gateway, DEFAULT_QUESTION_TIMEOUT_MS, ServerShutdownInterrupt } from "./gateway.js";
export type {
  LoopContext,
  LoopFn,
  LoopResult,
  GatewayOptions,
} from "./gateway.js";
export { createPushChannel, PushChannel } from "./push/channel.js";
export type { PushOptions } from "./push/channel.js";
export { EventQueue } from "./push/queue.js";
export { DeviceStore } from "./push/devices.js";
export { CallChannel } from "./call/channel.js";

const DEFAULT_CHANNELS = ["push"] as const;

interface PushConfig {
  port?: number;
  publicUrl?: string;
  name?: string;
  openTunnel?: boolean;
}

interface GatewayConfig {
  channels: string[];
  push: PushConfig;
  questionTimeoutMs: number;
}

function normalizeQuestionTimeout(raw: unknown): number {
  const fromEnv = Number(env.questionTimeoutMs ?? "");
  const value = env.questionTimeoutMs !== undefined && env.questionTimeoutMs.trim() !== ""
    ? fromEnv
    : typeof raw === "number"
      ? raw
      : undefined;
  return value !== undefined && Number.isFinite(value) ? value : DEFAULT_QUESTION_TIMEOUT_MS;
}

function readGateway(raw: unknown): GatewayConfig {
  const fallback: GatewayConfig = {
    channels: [...DEFAULT_CHANNELS],
    push: {},
    questionTimeoutMs: normalizeQuestionTimeout(undefined),
  };
  if (typeof raw !== "object" || raw === null) return fallback;
  const gw = (raw as Record<string, unknown>)["gateway"];
  if (typeof gw !== "object" || gw === null) return fallback;
  const g = gw as Record<string, unknown>;
  const questionTimeoutMs = normalizeQuestionTimeout(g["questionTimeoutMs"]);
  const c = g["channels"];
  let channels: string[];
  if (!Array.isArray(c)) {
    if (c !== undefined) log.warn(`[gateway] ignoring gateway.channels (expected an array, got ${typeof c})`);
    channels = [...DEFAULT_CHANNELS];
  } else {
    const seen = new Set<string>();
    for (const x of c) {
      if (typeof x === "string" && x.trim() !== "" && !seen.has(x)) seen.add(x);
    }
    channels = seen.size === 0 ? [...DEFAULT_CHANNELS] : [...seen].filter((name) => name !== "console");
  }
  const pushRaw = g["push"];
  const push: PushConfig = {};
  if (typeof pushRaw === "object" && pushRaw !== null) {
    const p = pushRaw as Record<string, unknown>;
    const port = Number(p["port"]);
    if (Number.isFinite(port) && port > 0) push.port = port;
    if (typeof p["publicUrl"] === "string" && p["publicUrl"].trim() !== "") push.publicUrl = p["publicUrl"].trim();
    if (typeof p["name"] === "string" && p["name"].trim() !== "") push.name = p["name"].trim();
    if (typeof p["openTunnel"] === "boolean") push.openTunnel = p["openTunnel"];
  }

  return { channels, push, questionTimeoutMs };
}

export function readGatewayConfig(raw: unknown): {
  channels: string[];
  push: PushConfig;
  questionTimeoutMs: number;
} {
  const { channels, push, questionTimeoutMs } = readGateway(raw);
  return { channels, push, questionTimeoutMs };
}

/** The channel the system uses to notify (routines, failures): the one the person has open.
 * Headless work has no terminal delivery. */
export function systemChannelOf(names: readonly string[]): string {
  return names.includes("push") ? "push" : names[0] ?? "internal";
}

interface CreateChannelsOptions {
  /** Explicit push options (dataDir/publicUrl). Take precedence over config. */
  push?: PushOptions;
  raw?: unknown;
  cwd?: string;
}

export function createChannels(
  names: string[],
  opts: CreateChannelsOptions = {},
): Channel[] {
  return names.map((name) => {
    if (name === "push") {
      const raw = opts.raw ?? readRawConfigSync(opts.cwd);
      const gw = readGateway(raw);
      return createPushChannel({ ...gw.push, ...opts.push });
    }
    throw new Error(
      `[gateway] unknown channel: ${name}`,
    );
  });
}
