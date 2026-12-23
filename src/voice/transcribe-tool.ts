import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import type { AsrLoader } from "./asr-local.js";
import type { AudioDecoderSeams } from "./audio-decode.js";
import { sttLanguage, transcribeAudio, type SttProvider } from "./transcribe-core.js";

export interface TranscribeRuntimeSettings {
  provider?: SttProvider;
  language?: string;
  likelyLanguage?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

interface TranscribeToolDeps {
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  model?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  provider?: SttProvider;
  /** Live settings chosen in the app; when present they win over env defaults. */
  settings?: () => TranscribeRuntimeSettings;
  loadAsr?: AsrLoader;
  decoders?: AudioDecoderSeams;
  /** Reads the file a `path` input points at; base.ts supplies the sandboxed reader. */
  readAudio?: (path: string) => Promise<Uint8Array>;
}

interface AudioInput {
  path?: string;
  audioBase64?: string;
  filename?: string;
}

/**
 * Resolves the tool input to bytes. The path form exists because a real
 * recording as base64 (a 135 KB note is ~180 KB encoded) exceeds the tool-output
 * caps, so the agent could neither build nor recover that input; it already knows
 * where the file landed. Exactly one of path/audioBase64 is accepted so a stale
 * inline copy cannot silently win over the file the model meant.
 */
async function readAudioInput(
  input: AudioInput,
  readAudio: (path: string) => Promise<Uint8Array>,
): Promise<{ audio: Uint8Array; filename: string }> {
  const path = (input.path ?? "").trim();
  const inline = (input.audioBase64 ?? "").trim();
  if (path !== "" && inline !== "") {
    throw new Error("pass either path or audioBase64, not both");
  }
  if (path === "") {
    if (inline === "") throw new Error("missing audio: pass path or audioBase64");
    return {
      audio: Buffer.from(inline, "base64"),
      filename: (input.filename ?? "").trim() || "audio.wav",
    };
  }
  const audio = await readAudio(path).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`audio file not found: ${path}`);
    throw new Error(`cannot read audio file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  });
  // A file with no extension still needs a name; remote providers infer the format from it.
  return { audio, filename: (input.filename ?? "").trim() || basename(path) || "audio.wav" };
}

const readAudioFromDisk = async (path: string): Promise<Uint8Array> => readFile(path);

/**
 * Tool factory for "transcribe" (audio path or base64 → text). Not registered
 * automatically: caller adds to registry manually if needed.
 */
export function createTranscribeTool(deps?: TranscribeToolDeps): Tool {
  return tool({
    description:
      "Transcribes audio to text using the local STT model or an OpenAI-compatible transcription endpoint, with automatic fallback. Pass the file's path; base64 audio is still accepted. Returns a concrete failure message when no provider can transcribe it.",
    inputSchema: zodSchema(
      z.object({
        path: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Path to the audio file on disk (wav/ogg/mp3 decoded locally; m4a/aac need a remote provider); prefer this over audioBase64",
          ),
        audioBase64: z
          .string()
          .min(1)
          .optional()
          .describe("Audio encoded in base64 (wav/ogg/mp3; m4a/aac need a remote provider)"),
        filename: z.string().optional().describe("File name for the provider; defaults to the path's name"),
        language: z.string().optional().describe("Optional ISO-639-1 code, e.g. 'en' or 'es'"),
      }),
    ),
    execute: async (input) => {
      const { audio, filename } = await readAudioInput(input, deps?.readAudio ?? readAudioFromDisk);
      const live = deps?.settings?.();
      const liveLanguage = live?.language?.trim() ?? "";
      const liveModel = live?.model?.trim() ?? "";
      const liveKey = live?.apiKey?.trim() ?? "";
      const liveBaseUrl = live?.baseUrl?.trim() ?? "";
      return transcribeAudio(audio, {
        filename,
        language: input.language ?? (liveLanguage !== "" ? liveLanguage : sttLanguage(deps?.env)),
        likelyLanguage: live?.likelyLanguage,
        apiKey: liveKey !== "" ? liveKey : deps?.apiKey,
        env: deps?.env,
        model: liveModel !== "" ? liveModel : deps?.model,
        baseUrl: liveBaseUrl !== "" ? liveBaseUrl : deps?.baseUrl,
        fetchFn: deps?.fetchFn,
        provider: live?.provider ?? deps?.provider,
        loadAsr: deps?.loadAsr,
        decoders: deps?.decoders,
      });
    },
  });
}
