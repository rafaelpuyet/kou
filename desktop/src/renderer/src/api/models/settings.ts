import { parseMemoryModelsStatus, parseVoiceModelsStatus } from "./catalog";
import type { MemorySettings, SttSettings, VoiceSettings } from "./catalog";
import { asObject, bool, list, num, parseDeviceTimestamp, str } from "./parse";
import type { Json } from "./parse";

export interface ServerDevice {
  id: string;
  name: string;
  revoked: boolean;
  createdAt: string | null;
  lastSeen: string | null;
  hasKey?: boolean;
}

export interface ServerSettings {
  voice: VoiceSettings;
  stt: SttSettings;
  memory: MemorySettings;
  compactionThreshold: number;
  telemetry: { enabled: boolean };
}

export interface UsageTotals {
  requests: number;
  ok: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface UsageSnapshot {
  from: string | null;
  to: string;
  totals: UsageTotals;
  byDay: Array<{ day: string } & UsageTotals>;
  byProviderModel: Array<{ provider: string; model: string } & UsageTotals>;
  byRoutine: Array<{ name: string } & UsageTotals>;
  bySession: Array<{ sessionId: string; name: string } & UsageTotals>;
  /** Absent on a server that does not cross sessions and models. */
  bySessionModel?: Array<{ sessionId: string; name: string; provider: string; model: string } & UsageTotals>;
  byOrigin: Array<{ origin: string } & UsageTotals>;
}

export function parseServerDevice(raw: unknown): ServerDevice {
  const json = asObject(raw);
  return {
    id: str(json.id),
    name: str(json.name, "device"),
    revoked: json.revoked === true,
    createdAt: parseDeviceTimestamp(json.createdAt),
    lastSeen: parseDeviceTimestamp(json.lastSeen),
    ...(typeof json.hasKey === "boolean" ? { hasKey: json.hasKey } : {}),
  };
}

export function parseServerSettings(raw: unknown): ServerSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const json = raw as Json;
  if (!("voice" in json) && !("stt" in json) && !("memory" in json)) return null;
  const voice = asObject(json.voice);
  const openai = asObject(voice.openai);
  const stt = asObject(json.stt);
  const memory = asObject(json.memory);
  const memoryEmbedder = asObject(memory.embedder);
  const memoryReranker = asObject(memory.reranker);
  const embedderProvider = str(memoryEmbedder.provider) === "http" ? "http" : "local";
  const rerankerRaw = str(memoryReranker.provider);
  const rerankerProvider = rerankerRaw === "http" || rerankerRaw === "off" ? rerankerRaw : "local";
  const telemetry = asObject(json.telemetry);
  const formatRaw = str(openai.format, "mp3");
  return {
    voice: {
      provider: str(voice.provider),
      voice: str(voice.voice),
      language: str(voice.language),
      speed: num(voice.speed),
      engines: list(voice.engines).filter((item): item is string => typeof item === "string"),
      openai: {
        baseUrl: str(openai.baseUrl),
        model: str(openai.model),
        voice: str(openai.voice, "alloy") || "alloy",
        format: formatRaw === "wav" ? "wav" : "mp3",
        hasKey: openai.hasKey === true,
      },
      models: parseVoiceModelsStatus(voice.models),
    },
    stt: {
      provider: str(stt.provider),
      language: str(stt.language),
      model: str(stt.model),
      baseUrl: str(stt.baseUrl),
      hasKey: stt.hasKey === true,
    },
    memory: {
      embedder: {
        provider: embedderProvider,
        baseUrl: str(memoryEmbedder.baseUrl),
        model: str(memoryEmbedder.model),
        hasKey: memoryEmbedder.hasKey === true,
      },
      reranker: {
        provider: rerankerProvider,
        baseUrl: str(memoryReranker.baseUrl),
        model: str(memoryReranker.model),
        hasKey: memoryReranker.hasKey === true,
      },
      models: parseMemoryModelsStatus(memory.models),
    },
    compactionThreshold: num(json.compactionThreshold, 0.8),
    telemetry: { enabled: bool(telemetry.enabled, true) },
  };
}

export function parseUsageTotals(raw: unknown): UsageTotals {
  const json = asObject(raw);
  return {
    requests: num(json.requests),
    ok: num(json.ok),
    failed: num(json.failed),
    inputTokens: num(json.inputTokens),
    outputTokens: num(json.outputTokens),
    cacheReadTokens: num(json.cacheReadTokens),
    cacheWriteTokens: num(json.cacheWriteTokens),
  };
}

export function parseUsageSnapshot(raw: unknown): UsageSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const json = raw as Json;
  if (!("totals" in json) && !("byDay" in json) && !("byProviderModel" in json)) return null;
  return {
    from: typeof json.from === "string" && json.from !== "" ? json.from : null,
    to: str(json.to),
    totals: parseUsageTotals(json.totals),
    byDay: list(json.byDay).map((item) => {
      const row = asObject(item);
      return { day: str(row.day), ...parseUsageTotals(row) };
    }),
    byProviderModel: list(json.byProviderModel).map((item) => {
      const row = asObject(item);
      return { provider: str(row.provider), model: str(row.model), ...parseUsageTotals(row) };
    }),
    byRoutine: list(json.byRoutine).map((item) => {
      const row = asObject(item);
      return { name: str(row.name), ...parseUsageTotals(row) };
    }),
    bySession: list(json.bySession).map((item) => {
      const row = asObject(item);
      return {
        sessionId: str(row.sessionId),
        name: str(row.name) || str(row.sessionId),
        ...parseUsageTotals(row),
      };
    }),
    ...(Array.isArray(json.bySessionModel)
      ? {
          bySessionModel: json.bySessionModel.map((item) => {
            const row = asObject(item);
            return {
              sessionId: str(row.sessionId),
              name: str(row.name) || str(row.sessionId),
              provider: str(row.provider),
              model: str(row.model),
              ...parseUsageTotals(row),
            };
          }),
        }
      : {}),
    byOrigin: list(json.byOrigin).map((item) => {
      const row = asObject(item);
      return { origin: str(row.origin), ...parseUsageTotals(row) };
    }),
  };
}
