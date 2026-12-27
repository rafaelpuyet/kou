import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import type { PhononRunner } from "./phonon-runtime.js";
import type { VoiceRuntimeDeps } from "./speak-engines.js";
import { synthesize } from "./speak-synth.js";
import { defaultVoiceSettings, type VoiceSettings } from "./speak-types.js";

interface SpeakToolDeps {
  dataDir: string;
  /** Static settings or a getter that reads the live choices on every call. */
  settings?: VoiceSettings | (() => VoiceSettings);
  timeoutMs?: number;
  /** Test seam for the local Phonon voice. */
  phonon?: PhononRunner;
  fetchFn?: typeof fetch;
}

/** Factory for the 'speak' tool. Unconditionally allowed, never needs approval. */
export function createSpeakTool(deps: SpeakToolDeps): Tool {
  const dir = (deps.dataDir ?? "").trim();
  if (dir === "") throw new Error("createSpeakTool requires dataDir");
  const current = (): VoiceSettings =>
    typeof deps.settings === "function"
      ? deps.settings()
      : (deps.settings ?? defaultVoiceSettings());
  const runtime: VoiceRuntimeDeps = {
    ...(deps.phonon !== undefined ? { phonon: deps.phonon } : {}),
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
  };
  const engines = ["phonon", "openai", ...Object.keys(current().providers)].join(", ");
  return tool({
    description:
      `Synthesizes text to speech into an audio file (engine: ${current().provider}; wav or the provider's format in <dataDir>/voice) and returns its path. It sends nothing: the audio reaches the person only when you pass that path in the media list of a send_message bubble, which can also carry one or two short lines of text. Never put MEDIA: inside a bubble's text, because it is not attached and the audio never arrives. Use it for what is better heard than read and has no shape to see: a dense explanation, something with nuance or several connected ideas, or a moment when listening is easier than looking. What has to be seen, compared, followed in order, explored, copied or kept at hand belongs in a widget, and short answers stay as text; a draft, a list or anything they need to copy, check or compare is not audio. ` +
      "`text` is read aloud, not displayed: the voice pronounces the characters it is given and never interprets them. Write what should be heard — no markdown, emoji, links or code fences, and numbers, acronyms, symbols, decimals and units spelled the way they are said (locale included: `1,13` and `5.000` in Spanish, `one point one three` in English)." +
      " An audio usually lasts 15 to 30 seconds (about 200 to 450 characters or 35 to 75 words) and a minute at most (about 600 to 900 characters or 100 to 150 words); longer material belongs in a document or a card.",
    inputSchema: zodSchema(
      z.object({
        text: z.string().min(1).max(5000).optional().describe("Text to synthesize (1-5000 chars). Aim for 15 to 30 seconds of speech, a minute at most"),
        voice: z.string().min(1).max(200).optional().describe("Local Phonon voice name, e.g. 'Noa' or 'Iker'"),
        language: z.string().min(2).max(10).optional().describe("Language of the local voice, e.g. 'es'"),
        provider: z.string().min(1).max(40).optional().describe(`Engine to use (${engines})`),
      }),
    ),
    execute: async (input) => {
      if (!input.text) throw new Error("speak requires 'text'");
      return synthesize(input.text, input, current(), dir, runtime);
    },
  });
}
