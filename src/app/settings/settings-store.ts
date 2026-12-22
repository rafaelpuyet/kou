// Live settings chosen from the app: voice engine, transcription, compaction and semantic
// search. Each lives in its own file under the data folder so a change is remembered across
// restarts. The transcription, remote voice and search keys are stored for the server only:
// the API reports whether they exist, never their value.
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomicSync } from "../../atomic.js";
import { readJsonObject, readJsonObjectToUpdate } from "../../storage/json-object.js";

export interface VoiceEngineChoice {
  command: string;
  args: string[];
  format: "mp3" | "wav";
}

export interface VoiceOpenAiChoice {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  voice?: string;
  format?: "mp3" | "wav";
}

export interface VoiceChoice {
  provider?: string;
  voice?: string;
  language?: string;
  speed?: number;
  /** External engines added from the app, merged over the configured ones. */
  providers?: Record<string, VoiceEngineChoice>;
  /** OpenAI-compatible TTS endpoint settings. */
  openai?: VoiceOpenAiChoice;
}

export interface SttChoice {
  provider?: string;
  language?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface TuningChoice {
  compactionThreshold?: number;
  /** `null` clears a configured override. */
  contextWindow?: number | null;
}

export type EmbedderProviderChoice = "local" | "http";
export type RerankerProviderChoice = "local" | "http" | "off";

export interface EmbedderChoice {
  provider?: EmbedderProviderChoice;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface RerankerChoice {
  provider?: RerankerProviderChoice;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

/** Semantic search choices: embeddings stay on (local or HTTP), the reranker can be off. */
export interface SearchChoice {
  embedder?: EmbedderChoice;
  reranker?: RerankerChoice;
}

export interface TelemetryState {
  enabled: boolean;
  installId: string;
  installSent?: boolean;
  lastHeartbeatAt?: string;
  usageOffset?: number;
}

function pathFor(dataDir: string, name: string): string {
  return join(resolve(dataDir), name);
}

function readObject(path: string): Record<string, unknown> {
  return readJsonObject(path) ?? {};
}

function writeObject(path: string, value: Record<string, unknown>, secret = false): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomicSync(path, JSON.stringify(value, null, 2), secret ? 0o600 : undefined);
}

const LEGACY_VOICE_STYLE = /^[FM][1-5]$/;

/** Moves an existing Supertonic choice to Phonon once, with a backup and rollback on failure. */
function migrateLegacyVoice(path: string, raw: Record<string, unknown>): Record<string, unknown> {
  if (raw["provider"] !== "supertonic") return raw;
  const next: Record<string, unknown> = { ...raw, provider: "phonon" };
  if (typeof next["voice"] === "string" && LEGACY_VOICE_STYLE.test(next["voice"].trim())) {
    next["voice"] = "";
  }
  next["speed"] = 1;
  const backup = `${path}.bak`;
  try {
    if (!existsSync(backup)) copyFileSync(path, backup);
    const openai = next["openai"];
    const hasKey =
      typeof openai === "object" &&
      openai !== null &&
      !Array.isArray(openai) &&
      typeof (openai as Record<string, unknown>)["apiKey"] === "string";
    writeObject(path, next, hasKey);
    return next;
  } catch {
    try {
      if (existsSync(backup)) copyFileSync(backup, path);
    } catch {
      // Keep the original file in place when the backup cannot be restored.
    }
    return raw;
  }
}

export function readVoiceChoice(dataDir: string): VoiceChoice {
  const path = pathFor(dataDir, "voice.json");
  const raw = migrateLegacyVoice(path, readObject(path));
  const out: VoiceChoice = {};
  if (typeof raw["provider"] === "string" && raw["provider"].trim() !== "") out.provider = raw["provider"].trim();
  if (typeof raw["voice"] === "string") out.voice = raw["voice"].trim();
  if (typeof raw["language"] === "string" && raw["language"].trim() !== "") out.language = raw["language"].trim();
  if (typeof raw["speed"] === "number" && Number.isFinite(raw["speed"]) && raw["speed"] > 0) out.speed = raw["speed"];
  const providers = raw["providers"];
  if (typeof providers === "object" && providers !== null && !Array.isArray(providers)) {
    const engines: Record<string, VoiceEngineChoice> = {};
    for (const [name, value] of Object.entries(providers as Record<string, unknown>)) {
      if (name.trim() === "" || typeof value !== "object" || value === null) continue;
      const entry = value as Record<string, unknown>;
      const command = typeof entry["command"] === "string" ? entry["command"].trim() : "";
      const args = Array.isArray(entry["args"])
        ? entry["args"].filter((item): item is string => typeof item === "string")
        : [];
      const format = entry["format"] === "mp3" ? "mp3" : "wav";
      if (command === "") continue;
      engines[name.trim()] = { command, args, format };
    }
    if (Object.keys(engines).length > 0) out.providers = engines;
  }
  const openai = raw["openai"];
  if (typeof openai === "object" && openai !== null && !Array.isArray(openai)) {
    const entry = openai as Record<string, unknown>;
    const remote: VoiceOpenAiChoice = {};
    if (typeof entry["baseUrl"] === "string") remote.baseUrl = entry["baseUrl"].trim();
    if (typeof entry["apiKey"] === "string" && entry["apiKey"].trim() !== "") {
      remote.apiKey = entry["apiKey"].trim();
    }
    if (typeof entry["model"] === "string") remote.model = entry["model"].trim();
    if (typeof entry["voice"] === "string") remote.voice = entry["voice"].trim();
    if (entry["format"] === "mp3" || entry["format"] === "wav") remote.format = entry["format"];
    if (Object.keys(remote).length > 0) out.openai = remote;
  }
  return out;
}

export function writeVoiceChoice(dataDir: string, patch: VoiceChoice): void {
  const path = pathFor(dataDir, "voice.json");
  const next: Record<string, unknown> = { ...readJsonObjectToUpdate(path) };
  if (patch.provider !== undefined) next["provider"] = patch.provider;
  if (patch.voice !== undefined) next["voice"] = patch.voice;
  if (patch.language !== undefined) next["language"] = patch.language;
  if (patch.speed !== undefined) next["speed"] = patch.speed;
  if (patch.providers !== undefined) {
    const current =
      typeof next["providers"] === "object" && next["providers"] !== null && !Array.isArray(next["providers"])
        ? (next["providers"] as Record<string, unknown>)
        : {};
    next["providers"] = { ...current, ...patch.providers };
  }
  if (patch.openai !== undefined) {
    const current =
      typeof next["openai"] === "object" && next["openai"] !== null && !Array.isArray(next["openai"])
        ? (next["openai"] as Record<string, unknown>)
        : {};
    const merged: Record<string, unknown> = { ...current };
    if (patch.openai.baseUrl !== undefined) merged["baseUrl"] = patch.openai.baseUrl;
    if (patch.openai.model !== undefined) merged["model"] = patch.openai.model;
    if (patch.openai.voice !== undefined) merged["voice"] = patch.openai.voice;
    if (patch.openai.format !== undefined) merged["format"] = patch.openai.format;
    if (patch.openai.apiKey !== undefined) {
      if (patch.openai.apiKey.trim() === "") delete merged["apiKey"];
      else merged["apiKey"] = patch.openai.apiKey.trim();
    }
    next["openai"] = merged;
  }
  const openaiValue = next["openai"];
  const hasOpenAiKey =
    typeof openaiValue === "object" &&
    openaiValue !== null &&
    !Array.isArray(openaiValue) &&
    typeof (openaiValue as Record<string, unknown>)["apiKey"] === "string";
  writeObject(path, next, hasOpenAiKey);
}

export function readSttChoice(dataDir: string): SttChoice {
  const raw = readObject(pathFor(dataDir, "stt.json"));
  const out: SttChoice = {};
  if (typeof raw["provider"] === "string" && raw["provider"].trim() !== "") out.provider = raw["provider"].trim();
  if (typeof raw["language"] === "string") out.language = raw["language"].trim();
  if (typeof raw["model"] === "string") out.model = raw["model"].trim();
  if (typeof raw["baseUrl"] === "string") out.baseUrl = raw["baseUrl"].trim();
  if (typeof raw["apiKey"] === "string" && raw["apiKey"].trim() !== "") out.apiKey = raw["apiKey"].trim();
  return out;
}

export function writeSttChoice(dataDir: string, patch: SttChoice): void {
  const path = pathFor(dataDir, "stt.json");
  const next: Record<string, unknown> = { ...readJsonObjectToUpdate(path) };
  if (patch.provider !== undefined) next["provider"] = patch.provider;
  if (patch.language !== undefined) next["language"] = patch.language;
  if (patch.model !== undefined) next["model"] = patch.model;
  if (patch.baseUrl !== undefined) next["baseUrl"] = patch.baseUrl;
  if (patch.apiKey !== undefined) {
    if (patch.apiKey.trim() === "") delete next["apiKey"];
    else next["apiKey"] = patch.apiKey.trim();
  }
  writeObject(path, next, true);
}

export function readTuningChoice(dataDir: string): TuningChoice {
  const raw = readObject(pathFor(dataDir, "tuning.json"));
  const out: TuningChoice = {};
  if (typeof raw["compactionThreshold"] === "number" && Number.isFinite(raw["compactionThreshold"])) {
    out.compactionThreshold = raw["compactionThreshold"];
  }
  if (raw["contextWindow"] === null) out.contextWindow = null;
  else if (typeof raw["contextWindow"] === "number" && Number.isFinite(raw["contextWindow"])) {
    out.contextWindow = raw["contextWindow"];
  }
  return out;
}

export function writeTuningChoice(dataDir: string, patch: TuningChoice): void {
  const path = pathFor(dataDir, "tuning.json");
  const next: Record<string, unknown> = { ...readJsonObjectToUpdate(path) };
  if (patch.compactionThreshold !== undefined) next["compactionThreshold"] = patch.compactionThreshold;
  if (patch.contextWindow !== undefined) next["contextWindow"] = patch.contextWindow;
  writeObject(path, next);
}

function readSearchEntry(
  raw: unknown,
  providers: ReadonlySet<string>,
): { provider?: string; baseUrl?: string; model?: string; apiKey?: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const entry = raw as Record<string, unknown>;
  const out: { provider?: string; baseUrl?: string; model?: string; apiKey?: string } = {};
  if (typeof entry["provider"] === "string") {
    const provider = entry["provider"].trim().toLowerCase();
    if (providers.has(provider)) out.provider = provider;
  }
  if (typeof entry["baseUrl"] === "string") out.baseUrl = entry["baseUrl"].trim();
  if (typeof entry["model"] === "string") out.model = entry["model"].trim();
  if (typeof entry["apiKey"] === "string" && entry["apiKey"].trim() !== "") {
    out.apiKey = entry["apiKey"].trim();
  }
  return out;
}

const EMBEDDER_PROVIDERS: ReadonlySet<string> = new Set(["local", "http"]);
const RERANKER_PROVIDERS: ReadonlySet<string> = new Set(["local", "http", "off"]);

export function readSearchChoice(dataDir: string): SearchChoice {
  const raw = readObject(pathFor(dataDir, "search.json"));
  const out: SearchChoice = {};
  const embedder = readSearchEntry(raw["embedder"], EMBEDDER_PROVIDERS);
  if (Object.keys(embedder).length > 0) out.embedder = embedder as EmbedderChoice;
  const reranker = readSearchEntry(raw["reranker"], RERANKER_PROVIDERS);
  if (Object.keys(reranker).length > 0) out.reranker = reranker as RerankerChoice;
  return out;
}

function mergeSearchEntry(
  current: Record<string, unknown>,
  patch: EmbedderChoice | RerankerChoice,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current };
  if (patch.provider !== undefined) merged["provider"] = patch.provider;
  if (patch.baseUrl !== undefined) merged["baseUrl"] = patch.baseUrl;
  if (patch.model !== undefined) merged["model"] = patch.model;
  if (patch.apiKey !== undefined) {
    if (patch.apiKey.trim() === "") delete merged["apiKey"];
    else merged["apiKey"] = patch.apiKey.trim();
  }
  return merged;
}

export function writeSearchChoice(dataDir: string, patch: SearchChoice): void {
  const path = pathFor(dataDir, "search.json");
  const next: Record<string, unknown> = { ...readJsonObjectToUpdate(path) };
  if (patch.embedder !== undefined) {
    const current =
      typeof next["embedder"] === "object" && next["embedder"] !== null && !Array.isArray(next["embedder"])
        ? (next["embedder"] as Record<string, unknown>)
        : {};
    next["embedder"] = mergeSearchEntry(current, patch.embedder);
  }
  if (patch.reranker !== undefined) {
    const current =
      typeof next["reranker"] === "object" && next["reranker"] !== null && !Array.isArray(next["reranker"])
        ? (next["reranker"] as Record<string, unknown>)
        : {};
    next["reranker"] = mergeSearchEntry(current, patch.reranker);
  }
  const hasKey = (entry: unknown): boolean =>
    typeof entry === "object" &&
    entry !== null &&
    !Array.isArray(entry) &&
    typeof (entry as Record<string, unknown>)["apiKey"] === "string";
  writeObject(path, next, hasKey(next["embedder"]) || hasKey(next["reranker"]));
}

export function readTelemetryState(dataDir: string): TelemetryState {
  const path = pathFor(dataDir, "telemetry.json");
  const raw = readJsonObject(path);
  // An unreadable file may hold an opt-out: it never turns telemetry back on.
  if (raw === undefined) return { enabled: false, installId: randomUUID() };
  let changed = false;
  const enabled = typeof raw["enabled"] === "boolean" ? raw["enabled"] : true;
  if (typeof raw["enabled"] !== "boolean") changed = true;
  let installId = typeof raw["installId"] === "string" ? raw["installId"].trim() : "";
  if (installId === "") {
    installId = randomUUID();
    changed = true;
  }
  const state: TelemetryState = { enabled, installId };
  if (typeof raw["installSent"] === "boolean") state.installSent = raw["installSent"];
  if (typeof raw["lastHeartbeatAt"] === "string" && raw["lastHeartbeatAt"].trim() !== "") {
    state.lastHeartbeatAt = raw["lastHeartbeatAt"].trim();
  }
  if (typeof raw["usageOffset"] === "number" && Number.isFinite(raw["usageOffset"]) && raw["usageOffset"] >= 0) {
    state.usageOffset = Math.floor(raw["usageOffset"]);
  }
  if (changed) writeTelemetryState(dataDir, state);
  return state;
}

export function writeTelemetryState(dataDir: string, state: TelemetryState): void {
  const path = pathFor(dataDir, "telemetry.json");
  const value: Record<string, unknown> = { enabled: state.enabled, installId: state.installId };
  if (state.installSent !== undefined) value["installSent"] = state.installSent;
  if (state.lastHeartbeatAt !== undefined) value["lastHeartbeatAt"] = state.lastHeartbeatAt;
  if (state.usageOffset !== undefined) value["usageOffset"] = state.usageOffset;
  writeObject(path, value);
}
