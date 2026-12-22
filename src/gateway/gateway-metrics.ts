import { appendFileSync } from "node:fs";
import type { Incoming } from "./channel.js";
import { log } from "../logger.js";

export interface TurnMetrics {
  turnId: string;
  at: string;
  channel: "push" | "call";
  user: string;
  startedAt: string;
  endedAt: string;
  steps: number;
  toolCalls: number;
  bubbles: number;
  delivered: boolean;
  reason: "delivered" | "queued" | "silent" | "failed" | "interrupted" | "limit";
  model: string;
}

export function startMetrics(turnId: string, { channel, user }: Incoming): TurnMetrics | undefined {
  if (channel !== "push" && channel !== "call") return undefined;
  return {
    turnId, channel, user, startedAt: new Date().toISOString(), at: "", endedAt: "",
    steps: 0, toolCalls: 0, bubbles: 0, delivered: false, reason: "silent", model: "",
  };
}

export function writeMetrics(path: string, metrics: TurnMetrics): void {
  metrics.at = metrics.endedAt = new Date().toISOString();
  try {
    appendFileSync(path, `${JSON.stringify(metrics)}\n`);
  } catch {
    log.warn("[metrics] could not append turn record");
  }
}
