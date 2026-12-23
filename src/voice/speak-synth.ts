import { readFile, rm } from "node:fs/promises";
import {
  aggregateFailures,
  attemptProviders,
  runAttempt,
  synthesizeOpenAiBytes,
  toWavBytes,
  type AttemptFailure,
  type VoiceRuntimeDeps,
} from "./speak-engines.js";
import { spokenText } from "./spoken-text.js";
import { openAiVoiceSettings, type SpeechFormat, type TtsResult, type VoiceSettings } from "./speak-types.js";

/** Picks the engine and synthesizes; every engine returns the same shape. */
export async function synthesize(
  text: string,
  input: { voice?: string; language?: string; provider?: string },
  settings: VoiceSettings,
  dir: string,
  deps: VoiceRuntimeDeps = {},
): Promise<TtsResult> {
  const clean = spokenText(text ?? "");
  if (clean === "") throw new Error("nothing to pronounce in the text");
  if (clean.length > 5000) throw new Error(`text of ${clean.length} chars exceeds the 5000 max`);
  const chosen = (input.provider ?? settings.provider ?? "phonon").trim() || "phonon";
  const openAiFormat = openAiVoiceSettings(settings).format;
  const failures: AttemptFailure[] = [];
  for (const provider of attemptProviders(chosen, settings, true)) {
    const outcome = await runAttempt(provider, clean, input, settings, dir, deps, openAiFormat);
    if (outcome.ok) return outcome.result;
    failures.push(outcome);
  }
  return aggregateFailures(failures);
}

/** Test button: runs only the selected engine so failures are not hidden by fallback. */
export async function testSynthesize(
  text: string,
  settings: VoiceSettings,
  dir: string,
  deps: VoiceRuntimeDeps = {},
): Promise<{ ok: true; audio: Uint8Array; format: SpeechFormat } | { ok: false; error: string }> {
  const clean = spokenText(text ?? "");
  if (clean === "") return { ok: false, error: "nothing to pronounce in the text" };
  if (clean.length > 5000) return { ok: false, error: `text of ${clean.length} chars exceeds the 5000 max` };
  const chosen = (settings.provider ?? "phonon").trim() || "phonon";
  const openAiFormat = openAiVoiceSettings(settings).format;
  const outcome = await runAttempt(chosen, clean, {}, settings, dir, deps, openAiFormat);
  if (!outcome.ok) return { ok: false, error: outcome.message };
  try {
    const audio = await readFile(outcome.result.path);
    return { ok: true, audio, format: outcome.result.format };
  } catch (err) {
    return {
      ok: false,
      error: `could not read the synthesized audio (${err instanceof Error ? err.message : String(err)})`,
    };
  } finally {
    await rm(outcome.result.path, { force: true }).catch(() => undefined);
  }
}

/** Raw audio bytes for the live call: always WAV, whatever engine is selected. */
export async function synthesizeVoiceBytes(
  text: string,
  settings: VoiceSettings,
  dir: string,
  deps: VoiceRuntimeDeps = {},
): Promise<{ audio: Uint8Array; format: "wav" }> {
  const clean = spokenText(text ?? "");
  if (clean === "") throw new Error("nothing to pronounce in the text");
  const chosen = (settings.provider || "phonon").trim() || "phonon";
  const failures: AttemptFailure[] = [];
  for (const provider of attemptProviders(chosen, settings, true)) {
    if (provider === "openai") {
      // Calls need WAV: request it directly from the provider instead of relying on ffmpeg.
      try {
        const { audio } = await synthesizeOpenAiBytes(clean, settings, {
          format: "wav",
          ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
        });
        return { audio, format: "wav" };
      } catch (err) {
        failures.push({
          ok: false,
          reason: "provider-failed",
          message: `the OpenAI-compatible voice failed (${(err instanceof Error ? err.message : String(err)).slice(0, 300)})`,
        });
        continue;
      }
    }
    const outcome = await runAttempt(provider, clean, {}, settings, dir, deps, "wav");
    if (!outcome.ok) {
      failures.push(outcome);
      continue;
    }
    try {
      const bytes = await readFile(outcome.result.path);
      return { audio: await toWavBytes(bytes, outcome.result.format, dir), format: "wav" };
    } catch (err) {
      failures.push({
        ok: false,
        reason: "provider-failed",
        message: `could not prepare WAV audio from ${provider} (${(err instanceof Error ? err.message : String(err)).slice(0, 300)})`,
      });
    } finally {
      await rm(outcome.result.path, { force: true }).catch(() => undefined);
    }
  }
  throw new Error(aggregateFailures(failures).message);
}

