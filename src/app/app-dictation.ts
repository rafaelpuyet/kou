import type { PushOptions } from "../gateway/index.js";
import { cleanDictationText } from "../voice/dictation.js";
import { transcribeAudio } from "../voice/transcribe.js";
import { typeText } from "../tools/computer/type-text.js";
import { restoreForegroundWindow } from "../tools/computer/backend.js";
import type { ComputerController } from "../tools/computer/index.js";
import { log } from "../logger.js";
import type { VoiceSubsystem } from "./app-voice.js";

export type DictationHandlers = NonNullable<PushOptions["dictation"]>;

interface DictationDeps {
  voice: VoiceSubsystem;
  computer: ComputerController;
}

export function createDictationHandlers({ voice, computer }: DictationDeps): DictationHandlers {
  return {
    prepare: () => {
      voice.keepDictationWarm();
      void voice.warmLocalStt().catch((err: unknown) =>
        log.warn(
          `[dictation] local STT warm failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    },
    release: () => voice.releaseDictationHold(),
    transcribe: async (audio, filename, options) => {
      const started = Date.now();
      const runtime = voice.sttRuntime();
      // The live preview hears the same words many times: only the local model does that for free.
      if (options?.preview === true && runtime.provider !== "local") return { ok: false, error: "live preview needs the local model" };
      try {
        const result = await transcribeAudio(audio, { filename, ...runtime, ...(options?.preview === true ? { fallback: false } : {}) });
        if (!result.ok) {
          log.info(`[dictation] transcribe ${Date.now() - started}ms failed: ${result.message}`);
          return { ok: false, error: result.message };
        }
        const text = cleanDictationText(result.text);
        if (options?.preview !== true) log.info(`[dictation] transcribe ${Date.now() - started}ms (${audio.length}B, ${text.length} chars)`);
        if (text === "") return { ok: false, error: "no speech was recognized" };
        return { ok: true, text };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.info(`[dictation] transcribe ${Date.now() - started}ms error: ${message}`);
        return { ok: false, error: message };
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
      try {
        const text = cleanDictationText(raw);
        if (text === "") return { ok: false, error: "no speech was recognized" };
        if (options?.window !== undefined) {
          const focused = await restoreForegroundWindow(computer.backend, options.window);
          if (!focused) return { ok: false, error: "could not focus the target window" };
        }
        await typeText(computer.backend, options?.continuation === true ? ` ${text}` : text, undefined, options?.window);
        log.info(`[dictation] type ${Date.now() - started}ms (${text.length} chars)`);
        return { ok: true, text };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.info(`[dictation] type ${Date.now() - started}ms error: ${message}`);
        return { ok: false, error: message };
      }
    },
    insert: async (audio, filename, options) => {
      if (!computer.isAvailable()) {
        return { ok: false, error: "desktop input is not available on this instance" };
      }
      try {
        const result = await transcribeAudio(audio, { filename, ...voice.sttRuntime() });
        if (!result.ok) return { ok: false, error: result.message };
        const text = cleanDictationText(result.text);
        if (text === "") return { ok: false, error: "no speech was recognized" };
        await typeText(computer.backend, options?.continuation === true ? ` ${text}` : text);
        return { ok: true, text };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
