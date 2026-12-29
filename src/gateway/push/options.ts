import type { KeyedProvider, RoutineTitleCode, SetupSession, SetupState, UpdateStatus } from "@kou/protocol";
import type { SessionInfo } from "../../session/sessions.js";
import type { ConnectorCredential, ConnectorReport } from "../../llm/connectors/index.js";
import type { CredentialTest } from "../../llm/connectors/probe.js";
import type { GoogleService } from "../../integrations/google.js";
import type { McpServerView } from "../../mcp/manifest.js";
import type { MemoryModelsStatus } from "../../memory/search/provisioning.js";
import type { VoiceModelsStatus } from "../../voice/provisioning.js";
import type {
  SttTestSettings,
  TranscribeTestResult,
  VoiceTestResult,
  VoiceTestSettings,
} from "../../voice/voice-api.js";
import type { Designer } from "../../view/designer/designer.js";
import type { DeviceStore } from "./devices.js";
import type {
  LiveDecisionModelOptions,
  LiveModelProfilesOptions,
  LivePermissionsOptions,
} from "./live-config.js";
import type { EventQueue } from "./queue.js";
import type { VoiceTurn } from "../call/live.js";
import type { runOpenTunnel } from "./tunnel.js";

/** The model catalog the phone shows: the same one the provider builds. */
export interface Catalog {
  providers: Array<{
    name: string;
    baseURL: string;
    models: Array<{ id: string; context?: number; images?: boolean; reasoning?: boolean; reasoningLevels?: string[]; custom?: boolean }>;
    decisionModels?: string[];
    origin?: "account" | "key" | "config";
    label?: string;
  }>;
  levels: string[];
}

export interface PushOptions {
  port?: number;
  host?: string;
  /** Draws the card of each approval. */
  designer?: Designer;
  /** Where kou.db and queue.sqlite live. */
  dataDir?: string;
  /** Stable local server identity; derived from dataDir when omitted. */
  instanceId?: string;
  /** Resolves a requested session id (omitted/blank = default) to a real one. */
  resolveSession?: (id?: string) => string;
  /** Readable session name attached to push notifications so the phone can title them. */
  sessionName?: (id: string) => string | undefined;
  /** Ends the work in flight of a session that was just deleted. */
  stopSession?: (id: string) => Promise<void>;
  /** Called after a session is created, renamed or deleted so other registries resync. */
  onSessionsChanged?: () => void | Promise<void>;
  /** Printed in the pairing payload; the phone stores whatever it was given. */
  publicUrl?: string;
  /** Notification relay. By default, kou's public one. */
  relayUrl?: string;
  openTunnel?: boolean;
  runTunnel?: typeof runOpenTunnel;
  name?: string;
  devices?: DeviceStore;
  queue?: EventQueue;
  /** Open turns with a durable checkpoint: the queue leaves them open for their resumed run. */
  resumableTurnIds?: ReadonlySet<string>;
  approvalTimeout?: number;
  /** Transcribes incoming audio. By default it uses an external service first and the local model
   *  behind. */
  transcribe?: (audio: Uint8Array, name: string) => Promise<string | null>;
  /** A call: receives the transcribed text and passes the model deltas to the channel. The
   * implementation connects `app.ts` with the gateway; without it, `/call` responds 503. */
  /** Test seam: how long a call waits for a device that lost its connection. */
  callReturnMs?: number;
  callTurn?: (text: string, opts: VoiceTurn) => Promise<string>;
  callTimeout?: number;
  /** The call's voice: returns the WAV of a sentence. Without this, the call is text only. */
  callSpeak?: (text: string) => Promise<Uint8Array>;
  /** Preloads local voice and transcription when the call opens, before the first sentence. */
  callWarm?: () => Promise<void>;
  /** Keeps the local transcription model loaded while the call is connected. */
  callHold?: () => () => void;
  callLanguage?: () => string;
  /** Snapshot of the subagents working in one chat session, included in `/history`. */
  subagents?: (sessionId: string) => { active: number; items: Array<{ id: string; name: string }> };
  /** Desktop control state for the on-screen indicator (`/computer/status`). */
  computer?: () => { active: boolean; available: boolean };
  /** Draws the QR code at startup. Tests turn it off so they do not pollute output. */
  printPairing?: boolean;
  /** The model and reasoning the agent works with, read and changed from the phone. */
  tuning?: {
    read: () => { model: string; reasoning: string };
  };
  inventory?: () => {
    mcp: { name: string; active: boolean; tools: string[] }[];
    loading: boolean;
  };
  /** What the app reads and changes from the server: provider, model, fallback, voice and transcription.
   *  Keys never travel; `apply` validates before applying and rejects what needs a restart. */
  settings?: {
    read: () => unknown;
    apply: (patch: unknown) => unknown;
  };
  /** Voice test buttons and local-model provisioning endpoints (`/voice/test`, `/voice/test/transcribe`, `/voice/prepare`). */
  voice?: {
    testSpeak?: (text: string, settings: VoiceTestSettings) => Promise<VoiceTestResult>;
    testTranscribe?: (
      audio: Uint8Array,
      filename: string,
      settings: SttTestSettings,
    ) => Promise<TranscribeTestResult>;
    prepare?: (opts: { sttModel?: string; tts?: boolean }) => Promise<VoiceModelsStatus> | VoiceModelsStatus;
  };
  /** Local embedding and reranker model preparation (`/memory/prepare`). */
  memory?: {
    prepare?: (
      opts: { embedderModel?: string; rerankerModel?: string; reranker?: boolean },
    ) => Promise<MemoryModelsStatus> | MemoryModelsStatus;
  };
  /** Global dictation: warm the local STT model when dictation starts, keep it loaded while
   *  dictation is active, transcribe recorded chunks (live preview and final tail) and type
   *  the finished text into the focused field. */
  dictation?: {
    prepare?: () => void | Promise<void>;
    release?: () => void;
    transcribe?: (
      audio: Uint8Array,
      filename: string,
      options?: { preview?: boolean; signal?: AbortSignal },
    ) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
    type?: (
      text: string,
      options?: { continuation?: boolean; window?: number; signal?: AbortSignal },
    ) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
    foreground?: () => number | null;
    focus?: (window: number) => Promise<boolean> | boolean;
  };
  /** Active routines, as the apps list them. The prompt travels so one can
   *  read what each does without opening the computer. */
  routines?: () => Promise<
    Array<{
      id?: string;
      name: string;
      titleCode?: RoutineTitleCode;
      schedule: string;
      next: string | null;
      paused: boolean;
      system: boolean;
      prompt?: string;
      /** Its own model profile, "" when it follows its session. Absent when it runs no model of its own. */
      modelProfile?: string;
    }>
  >;
  /** False when the routine does not exist or cannot choose a model profile. */
  setRoutineProfile?: (id: string, profile: string) => Promise<boolean>;
  /** The configured provider's catalog, to choose a model from the phone instead of
   *  typing the name. Empty when the provider does not publish it. */
  catalog?: () => Promise<Catalog>;
  /** Credential sources that already exist on this machine: a Codex session, the keys
   *  of OpenCode. It detects without secrets; delivers the credential only on import. */
  connectors?: {
    declare: () => Array<{ id: string; label: string; reads: string[] }>;
    detect: () => Promise<ConnectorReport[]>;
    extract: (connector: string, source: string) => Promise<ConnectorCredential>;
    test?: (credential: ConnectorCredential) => Promise<CredentialTest>;
  };
  /** Official clients of this computer (`/clients`). */
  clients?: import("../../app/models/app-clients.js").ClientHandlers;
  /** Linked providers: remove an entry (`DELETE /providers`) or ask one of its models for a real answer. */
  providers?: {
    test?: (model: string) => Promise<CredentialTest>;
    remove: (name: string) => void | Promise<void>;
    /** Models added by hand to a provider (`/providers/custom-models`). */
    addModel?: (provider: string, model: string) => void;
    removeModel?: (provider: string, model: string) => void;
    /** Hand-entered providers, only for the server's own computer (`/providers/keyed`). */
    setKeyed?: (provider: KeyedProvider) => void;
    removeKeyed?: (provider: string) => void;
  };
  /** Update feed status and trigger; absent when updates are not wired on this instance. */
  update?: {
    status: (force?: boolean) => Promise<UpdateStatus> | UpdateStatus;
    apply: () => Promise<UpdateStatus> | UpdateStatus;
  };
  /** Read-only Google integration: account status, OAuth start/callback and disconnect. */
  google?: GoogleService;
  /** MCP administration from the phone: redacted list, manifest mutations and reload. */
  mcp?: {
    list: () => McpServerView[] | Promise<McpServerView[]>;
    add: (input: unknown) => void | Promise<void>;
    remove: (name: unknown) => void | Promise<void>;
    setAccess: (name: unknown, access: unknown) => void | Promise<void>;
    reload: () => void | Promise<void>;
  };
  /** Live per-action permissions: snapshot, atomic config persistence and shared Policy update. */
  permissions?: LivePermissionsOptions;
  /** Live model profiles: list and full replacement persisted to kou.config.json. */
  modelProfiles?: LiveModelProfilesOptions;
  /** Global decision model used only by codemode `classify`. */
  decisionModel?: LiveDecisionModelOptions;
  /** The first run, owned by the server so any app can go on with it (`/setup`). */
  setup?: {
    state: () => Promise<SetupState>;
    /** False while another reply is being written. */
    message: (text: string) => Promise<boolean>;
    finish: (sessions: readonly SetupSession[]) => Promise<SessionInfo[]>;
  };
  /** Aggregated local token usage; `days` is 7, 30 or 0 for all time. */
  usage?: (days: number) => unknown | Promise<unknown>;
}
