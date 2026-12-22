// Validation-first live settings change: unknown fields reject the whole patch.
import { SettingsPatchSchema } from "@kou/protocol";
import { defaultMemory, readSettings } from "./settings-snapshot.js";
import type { SettingsDeps, SettingsSnapshot } from "./settings-snapshot.js";
import {
  validateMemoryPatch,
  validateSttPatch,
  validateTelemetryPatch,
  validateVoicePatch,
} from "./settings-validate.js";

/** What the app can change without restarting. Model/provider choices live in `/model-profiles`. */
const LIVE_KEYS = Object.keys(SettingsPatchSchema.shape);

/**
 * Validates the whole change before applying anything: a request carrying an unknown key is
 * rejected without changing settings, so nothing ends up half applied and half rejected.
 */
export function applySettings(patch: unknown, deps: SettingsDeps): SettingsSnapshot {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new Error("settings must be a JSON object");
  }
  const entries = Object.entries(patch as Record<string, unknown>);
  const unknown = entries
    .map(([key]) => key)
    .filter((key) => !LIVE_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new Error(
      `only ${LIVE_KEYS.join(", ")} can be changed here; ${unknown.join(", ")} is not available`,
    );
  }
  const body = patch as Record<string, unknown>;
  const voice = body["voice"] !== undefined ? validateVoicePatch(body["voice"], deps.voice()) : undefined;
  const stt = body["stt"] !== undefined ? validateSttPatch(body["stt"]) : undefined;
  const memory =
    body["memory"] !== undefined
      ? validateMemoryPatch(body["memory"], deps.memory?.() ?? defaultMemory())
      : undefined;
  let threshold: number | undefined;
  if (body["compactionThreshold"] !== undefined) {
    const value = body["compactionThreshold"];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0.1 || value > 0.95) {
      throw new Error("compactionThreshold has to be a number between 0.1 and 0.95");
    }
    threshold = value;
  }
  let telemetryEnabled: boolean | undefined;
  if (body["telemetry"] !== undefined) {
    telemetryEnabled = validateTelemetryPatch(body["telemetry"]);
  }

  if (voice !== undefined) deps.setVoice(voice);
  if (stt !== undefined) deps.setStt(stt);
  if (memory !== undefined) deps.setMemory?.(memory);
  if (threshold !== undefined) deps.setCompactionThreshold(threshold);
  if (telemetryEnabled !== undefined) deps.setTelemetry?.(telemetryEnabled);
  return readSettings(deps);
}
