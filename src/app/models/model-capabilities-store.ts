// Persisted input modalities and context window per canonical `provider/model` reference. NULL means
// unknown; catalog rows carry the provider's declared set, learned rows confirm or reject use.
import { withDb } from "../../storage/database.js";
import type { ModelCapabilities } from "../../llm/provider.js";

export type CapabilitySource = "catalog" | "learned";

const FIELDS = ["vision", "audio", "video", "documents"] as const;

function capabilitiesOf(row: Record<string, unknown>): ModelCapabilities | undefined {
  const caps: ModelCapabilities = {};
  let known = false;
  for (const field of FIELDS) {
    const value = row[field];
    if (value === 0 || value === 1) {
      caps[field] = value === 1;
      known = true;
    }
  }
  return known ? caps : undefined;
}

export function loadModelCapabilities(dataDir: string): Map<string, ModelCapabilities> {
  const out = new Map<string, ModelCapabilities>();
  withDb(dataDir, (db) => {
    const rows = db
      .prepare("SELECT ref, vision, audio, video, documents FROM model_capabilities")
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const ref = typeof row["ref"] === "string" ? row["ref"].trim() : "";
      if (ref === "") continue;
      const caps = capabilitiesOf(row);
      if (caps !== undefined) out.set(ref, caps);
    }
  });
  return out;
}

/** Merges the given modalities into the persisted row; undefined fields keep the stored value. */
export function saveModelCapabilities(
  dataDir: string,
  ref: string,
  patch: ModelCapabilities,
  source: CapabilitySource,
): void {
  const key = ref.trim();
  if (key === "") return;
  const values = FIELDS.map((field) => {
    const value = patch[field];
    return value === undefined ? null : value ? 1 : 0;
  });
  if (values.every((value) => value === null)) return;
  withDb(dataDir, (db) => {
    db.prepare(
      "INSERT INTO model_capabilities(ref, vision, audio, video, documents, source, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(ref) DO UPDATE SET " +
        "vision = COALESCE(excluded.vision, model_capabilities.vision), " +
        "audio = COALESCE(excluded.audio, model_capabilities.audio), " +
        "video = COALESCE(excluded.video, model_capabilities.video), " +
        "documents = COALESCE(excluded.documents, model_capabilities.documents), " +
        "source = excluded.source, updated_at = excluded.updated_at",
    ).run(key, ...values, source, new Date().toISOString());
  });
}

/** Published context windows; 0 is a model whose provider was asked and publishes none. */
export function loadContextWindows(dataDir: string): Map<string, number> {
  return withDb(dataDir, (db) => new Map((db
    .prepare("SELECT ref, context_window AS tokens FROM model_capabilities WHERE context_window IS NOT NULL")
    .all() as Array<{ ref: string; tokens: number }>).map((row) => [row.ref, row.tokens])));
}

export function saveContextWindow(dataDir: string, ref: string, tokens: number): void {
  withDb(dataDir, (db) => {
    db.prepare(
      "INSERT INTO model_capabilities(ref, context_window, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(ref) DO UPDATE SET context_window = excluded.context_window, updated_at = excluded.updated_at",
    ).run(ref, tokens, new Date().toISOString());
  });
}

/** Drops every stored row of a provider whose configuration changed or was removed. */
export function forgetProviderCapabilities(dataDir: string, provider: string): void {
  const name = provider.trim();
  if (name === "") return;
  const prefix = `${name}/`;
  withDb(dataDir, (db) => {
    db.prepare("DELETE FROM model_capabilities WHERE substr(ref, 1, ?) = ?").run(prefix.length, prefix);
  });
}
