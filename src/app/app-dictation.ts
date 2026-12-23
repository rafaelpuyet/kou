import type { PushOptions } from "../gateway/index.js";
import { cleanDictationText } from "../voice/dictation.js";
import { transcribeAudio } from "../voice/transcribe.js";
import { pasteText, type borrowClipboard } from "../tools/computer/paste-text.js";
import { typeText } from "../tools/computer/type-text.js";
import { restoreForegroundWindow } from "../tools/computer/backend.js";
import type { ComputerController } from "../tools/computer/index.js";
import { log } from "../logger.js";
import type { VoiceSubsystem } from "./app-voice.js";

export type DictationHandlers = NonNullable<PushOptions["dictation"]>;

/** Past this the person is better off copying the text than watching it arrive. */
const INSERT_LIMIT_MS = 10_000;

interface DictationDeps {
  voice: VoiceSubsystem;
  computer: ComputerController;
  insertLimitMs?: number;
  borrow?: typeof borrowClipboard;
}

export function createDictationHandlers({ voice, computer, insertLimitMs = INSERT_LIMIT_MS, borrow }: DictationDeps): DictationHandlers {
  let previews = { heard: 0, failed: 0, slowestMs: 0, lastError: "" };
  return {
    prepare: () => {
      voice.keepDictationWarm();
      void voice.warmLocalStt().catch((err: unknown) =>
        log.warn(
          `[dictation] local STT warm failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    },
    release: () => {
      // One line per dictation: zero previews means the widget never asked for any.
      const { heard, failed, slowestMs, lastError } = previews;
      log.info(`[dictation] live text: ${heard} previews, ${failed} failed, slowest ${slowestMs}ms${lastError === "" ? "" : `, last error: ${lastError}`}`);
      previews = { heard: 0, failed: 0, slowestMs: 0, lastError: "" };
      voice.releaseDictationHold();
    },
    transcribe: async (audio, filename, options) => {
      const started = Date.now();
      const preview = options?.preview === true;
      const runtime = voice.sttRuntime();
      const fail = (message: string): { ok: false; error: string } => {
        if (!preview) log.info(`[dictation] transcribe ${Date.now() - started}ms failed: ${message}`);
        else if (options?.signal?.aborted !== true && message !== "no speech was recognized") {
          previews.failed += 1;
          previews.lastError = message;
        }
        return { ok: false, error: message };
      };
      // The live preview hears the same words many times: only the local model does that for free.
      if (preview && runtime.provider !== "local") return fail("live preview needs the local model");
      try {
        const result = await transcribeAudio(audio, { filename, ...runtime, ...(preview ? { fallback: false } : {}), ...(options?.signal ? { signal: options.signal } : {}) });
        if (!result.ok) return fail(result.message);
        const text = cleanDictationText(result.text);
        if (preview) previews.heard += 1;
        else log.info(`[dictation] transcribe ${Date.now() - started}ms (${audio.length}B, ${text.length} chars)`);
        return text === "" ? fail("no speech was recognized") : { ok: true, text };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      } finally {
        if (preview) previews.slowestMs = Math.max(previews.slowestMs, Date.now() - started);
      }
    },
    foreground: () => {
      if (!computer.isAvailable()) return null;
      try {
        return computer.backend.foregroundWindow();
      } catch {
        return null;
      }
    },
    focus: async (window) => {
      if (!computer.isAvailable()) return false;
      try {
        return await restoreForegroundWindow(computer.backend, window);
      } catch {
        return false;
      }
    },
    type: async (raw, options) => {
      if (!computer.isAvailable()) {
        return { ok: false, error: "desktop input is not available on this instance" };
      }
      const started = Date.now();
      const limit = AbortSignal.timeout(insertLimitMs);
      const stop = options?.signal ? AbortSignal.any([limit, options.signal]) : limit;
      const progress = { typed: 0 };
      try {
        const text = cleanDictationText(raw);
        if (text === "") return { ok: false, error: "no speech was recognized" };
        if (options?.window !== undefined) {
          const focused = await restoreForegroundWindow(computer.backend, options.window);
          if (!focused) return { ok: false, error: "could not focus the target window" };
        }
        const inserted = options?.continuation === true ? ` ${text}` : text;
        const target = options?.window ?? computer.backend.foregroundWindow();
        const pasted = target !== null && (await pasteText(computer.backend, inserted, target, stop, borrow));
        if (!pasted) await typeText(computer.backend, inserted, stop, options?.window, progress);
        log.info(`[dictation] ${pasted ? "pasted" : "typed"} in ${Date.now() - started}ms (${text.length} chars)`);
        return { ok: true, text };
      } catch (err) {
        const message = limit.aborted ? "inserting the text took too long" : err instanceof Error ? err.message : String(err);
        log.info(`[dictation] insertion stopped after ${Date.now() - started}ms, ${progress.typed} chars typed: ${message}`);
        return { ok: false, error: message, ...(progress.typed > 0 ? { partial: true } : {}) };
      }
    },
  };
}
