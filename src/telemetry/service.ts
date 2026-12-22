import { log } from "../logger.js";
import { readTelemetryState, writeTelemetryState, type TelemetryState } from "../app/settings/settings-store.js";
import { readUsageSince, type UsageEntry } from "../usage/ledger.js";
import { PRODUCT_VERSION } from "../version.js";

const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_TELEMETRY_URL = "https://telemetry.kouagent.dev/v1/ingest";

export interface TelemetryOptions {
  dataDir: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
  version?: string;
  language?: string;
  os?: string;
  timeoutMs?: number;
}

interface UsageAggregate {
  provider: string;
  model: string;
  requests: number;
  ok: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

function resolveLanguage(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  if (explicit !== undefined && explicit.trim() !== "") return explicit.trim().slice(0, 35);
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof locale === "string" && locale.trim() !== "") return locale.trim().slice(0, 35);
  } catch {
    // Fall through to LANG.
  }
  const fromEnv = (env["LANG"] ?? env["LC_ALL"] ?? "").trim();
  return (fromEnv === "" ? "en" : fromEnv).slice(0, 35);
}

function aggregateUsage(entries: readonly UsageEntry[]): UsageAggregate[] {
  const rows = new Map<string, UsageAggregate>();
  for (const entry of entries) {
    const key = `${entry.provider}\u0000${entry.model}`;
    let row = rows.get(key);
    if (row === undefined) {
      row = {
        provider: entry.provider,
        model: entry.model,
        requests: 0,
        ok: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      rows.set(key, row);
    }
    row.requests += 1;
    if (entry.outcome === "ok") row.ok += 1;
    else row.failed += 1;
    row.inputTokens += entry.inputTokens;
    row.outputTokens += entry.outputTokens;
    row.cacheReadTokens += entry.cacheReadTokens;
    row.cacheWriteTokens += entry.cacheWriteTokens;
  }
  return [...rows.values()].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
}

export class TelemetryService {
  private readonly dataDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly intervalMs: number;
  private readonly version: string;
  private readonly language: string;
  private readonly os: string;
  private readonly timeoutMs: number;
  private readonly lifecycle = new AbortController();
  private state: TelemetryState;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;

  constructor(opts: TelemetryOptions) {
    this.dataDir = opts.dataDir;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => new Date());
    this.env = opts.env ?? process.env;
    this.intervalMs = opts.intervalMs ?? HOUR_MS;
    this.version = opts.version ?? PRODUCT_VERSION;
    this.language = resolveLanguage(opts.language, this.env);
    this.os = opts.os ?? process.platform;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.state = readTelemetryState(opts.dataDir);
  }

  get enabled(): boolean {
    return this.state.enabled;
  }

  get snapshot(): Readonly<TelemetryState> {
    return { ...this.state };
  }

  setEnabled(enabled: boolean): void {
    if (this.state.enabled === enabled) return;
    this.state = { ...this.state, enabled };
    if (enabled) this.skipUsage();
    this.persist();
    if (enabled) void this.runOnce();
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.timer.unref?.();
    void this.runOnce();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.lifecycle.abort();
  }

  private persist(): void {
    try {
      writeTelemetryState(this.dataDir, this.state);
    } catch (err) {
      log.warn(`[telemetry] could not save state: ${err instanceof Error ? err.name : "error"}`);
    }
  }

  private url(): string {
    const raw = this.env["KOU_TELEMETRY_URL"];
    if (raw === undefined) return DEFAULT_TELEMETRY_URL;
    const value = raw.trim();
    return value === "" || value.toLowerCase() === "off" ? "" : value;
  }

  private active(): boolean {
    return this.state.enabled && this.url() !== "" && !this.lifecycle.signal.aborted;
  }

  private async post(payload: Record<string, unknown>): Promise<boolean> {
    try {
      const signal = AbortSignal.any([
        this.lifecycle.signal,
        AbortSignal.timeout(this.timeoutMs),
      ]);
      const response = await this.fetchImpl(this.url(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
      if (!response.ok) {
        log.warn(`[telemetry] ${String(payload["type"])} rejected with status ${response.status}`);
        return false;
      }
      return true;
    } catch (err) {
      if (!this.lifecycle.signal.aborted) {
        log.warn(`[telemetry] ${String(payload["type"])} failed: ${err instanceof Error ? err.name : "error"}`);
      }
      return false;
    }
  }

  /** Usage recorded while telemetry was off is never sent, not even after turning it back on. */
  private skipUsage(): boolean {
    const current = this.state.usageOffset ?? 0;
    const usageOffset = readUsageSince(this.dataDir, current).nextOffset;
    if (usageOffset === current) return false;
    this.state = { ...this.state, usageOffset };
    return true;
  }

  runOnce(): Promise<void> {
    if (!this.active()) {
      if (!this.lifecycle.signal.aborted && this.skipUsage()) this.persist();
      return Promise.resolve();
    }
    if (this.pending !== undefined) return this.pending;
    let run: Promise<void>;
    run = this.execute().finally(() => {
      if (this.pending === run) this.pending = undefined;
    });
    this.pending = run;
    return run;
  }

  private async execute(): Promise<void> {
    if (this.state.installSent !== true) {
      const sent = await this.post({
        type: "install",
        installId: this.state.installId,
        version: this.version,
        language: this.language,
        os: this.os,
        at: this.now().toISOString(),
      });
      if (!sent) return;
      this.state = { ...this.state, installSent: true };
      this.persist();
    }

    if (!this.active()) return;
    const heartbeatAt = this.now().toISOString();
    const heartbeat = await this.post({
      type: "heartbeat",
      installId: this.state.installId,
      version: this.version,
      language: this.language,
      os: this.os,
      at: heartbeatAt,
    });
    if (heartbeat) {
      this.state = { ...this.state, lastHeartbeatAt: heartbeatAt };
      this.persist();
    }

    if (!this.active()) return;
    const offset = this.state.usageOffset;
    const delta = readUsageSince(this.dataDir, offset ?? 0);
    if (delta.entries.length > 0) {
      const sent = await this.post({
        type: "usage",
        installId: this.state.installId,
        version: this.version,
        at: this.now().toISOString(),
        fromOffset: delta.startOffset,
        entries: aggregateUsage(delta.entries),
      });
      if (sent && this.state.usageOffset === offset) {
        this.state = { ...this.state, usageOffset: delta.nextOffset };
        this.persist();
      }
    }
  }
}
