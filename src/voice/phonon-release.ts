export const PHONON_RELEASE = "0.9.0";

export type PhononLanguage = "en" | "es" | "fr" | "de" | "pt";
export const PHONON_LANGUAGES: readonly PhononLanguage[] = ["en", "es", "fr", "de", "pt"];

export function isPhononLanguage(value: string): value is PhononLanguage {
  return (PHONON_LANGUAGES as readonly string[]).includes(value);
}

export interface PhononRuntimeRelease {
  archive: string;
  dir: string;
  binary: string;
  bytes: number;
  sha256: string;
}

const RUNTIME_RELEASES: Readonly<Record<string, PhononRuntimeRelease>> = {
  "win32-x64": {
    archive: `ptts-${PHONON_RELEASE}-x86_64-pc-windows-msvc.zip`,
    dir: `ptts-${PHONON_RELEASE}-x86_64-pc-windows-msvc`,
    binary: "ptts.exe",
    bytes: 8_032_606,
    sha256: "54777696db0cf87a2e25ce2f2b8a217d08193739f9bee7f1250250fb69f66ebb",
  },
  "linux-x64": {
    archive: `ptts-${PHONON_RELEASE}-x86_64-unknown-linux-gnu.tar.gz`,
    dir: `ptts-${PHONON_RELEASE}-x86_64-unknown-linux-gnu`,
    binary: "ptts",
    bytes: 9_604_141,
    sha256: "29ef8439d772bc67420f51279647fa6491bab4abac8c1e68de61a09b498bfdec",
  },
  "linux-arm64": {
    archive: `ptts-${PHONON_RELEASE}-aarch64-unknown-linux-gnu.tar.gz`,
    dir: `ptts-${PHONON_RELEASE}-aarch64-unknown-linux-gnu`,
    binary: "ptts",
    bytes: 9_291_174,
    sha256: "b463a12780c40ca01636352bf76caa5dd9fb0e461a3d048ff3e5451ee4c1cd39",
  },
  "darwin-arm64": {
    archive: `ptts-${PHONON_RELEASE}-aarch64-apple-darwin.tar.gz`,
    dir: `ptts-${PHONON_RELEASE}-aarch64-apple-darwin`,
    binary: "ptts",
    bytes: 8_739_553,
    sha256: "18acf6351ddee4c8aa91459a2844319276b2c619c1cd35cbd647920f0d34b01a",
  },
  "darwin-x64": {
    archive: `ptts-${PHONON_RELEASE}-x86_64-apple-darwin.tar.gz`,
    dir: `ptts-${PHONON_RELEASE}-x86_64-apple-darwin`,
    binary: "ptts",
    bytes: 8_975_610,
    sha256: "ecc81d6f3a5b5ef2427a2ddf7a3e08a2dc652944f07740fea9f6138578bd6d07",
  },
};

export function phononRuntimeRelease(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PhononRuntimeRelease | undefined {
  return RUNTIME_RELEASES[`${platform}-${arch}`];
}

export interface PhononModelFile {
  name: string;
  bytes: number;
}

export interface PhononModelSpec {
  repo: string;
  revision: string;
  sizeMb: number;
  files: readonly PhononModelFile[];
}

const CONFIG_BYTES = 4_634;
const WEIGHTS_BYTES = 74_553_568;
const DEFAULT_VOICE_BYTES = 256_136;

export const PHONON_MODELS: Readonly<Record<PhononLanguage, PhononModelSpec>> = {
  en: {
    repo: "ldenoue/phonon-40m-en",
    revision: "d6bddbc82c1674cc3fdf81f164fd239687f0e54d",
    sizeMb: 75,
    files: [
      { name: "config.json", bytes: CONFIG_BYTES },
      { name: "tokenizer.json", bytes: 277_967 },
      { name: "model.q8.gguf", bytes: WEIGHTS_BYTES },
      { name: "default-voice.safetensors", bytes: DEFAULT_VOICE_BYTES },
    ],
  },
  es: {
    repo: "ldenoue/phonon-40m-es",
    revision: "accdd9f449d31108c24bab0ba122dab61f0ec7f0",
    sizeMb: 75,
    files: [
      { name: "config.json", bytes: CONFIG_BYTES },
      { name: "tokenizer.json", bytes: 278_837 },
      { name: "model.q8.gguf", bytes: WEIGHTS_BYTES },
      { name: "default-voice.safetensors", bytes: DEFAULT_VOICE_BYTES },
    ],
  },
  fr: {
    repo: "ldenoue/phonon-40m-fr",
    revision: "2aa111b62e40b3a4411d3b3892bfff3bea7bdffb",
    sizeMb: 75,
    files: [
      { name: "config.json", bytes: CONFIG_BYTES },
      { name: "tokenizer.json", bytes: 277_749 },
      { name: "model.q8.gguf", bytes: WEIGHTS_BYTES },
      { name: "default-voice.safetensors", bytes: DEFAULT_VOICE_BYTES },
    ],
  },
  de: {
    repo: "ldenoue/phonon-40m-de",
    revision: "2b1b7b73dc7f7de43a9468eb4f29c17398c878a2",
    sizeMb: 75,
    files: [
      { name: "config.json", bytes: CONFIG_BYTES },
      { name: "tokenizer.json", bytes: 278_111 },
      { name: "model.q8.gguf", bytes: WEIGHTS_BYTES },
      { name: "default-voice.safetensors", bytes: DEFAULT_VOICE_BYTES },
    ],
  },
  pt: {
    repo: "ldenoue/phonon-40m-pt",
    revision: "9bb5b952dc8643cc4bba2854271bd3a00666bdf6",
    sizeMb: 75,
    files: [
      { name: "config.json", bytes: CONFIG_BYTES },
      { name: "tokenizer.json", bytes: 279_034 },
      { name: "model.q8.gguf", bytes: WEIGHTS_BYTES },
      { name: "default-voice.safetensors", bytes: DEFAULT_VOICE_BYTES },
    ],
  },
};

export function phononModelSpec(language: string): PhononModelSpec {
  if (!isPhononLanguage(language)) {
    throw new Error(
      `local Phonon voice does not support language "${language}" (supported: ${PHONON_LANGUAGES.join(", ")})`,
    );
  }
  return PHONON_MODELS[language];
}

export const PHONON_VOICES_REPO = "gradium/phonon-voices";
export const PHONON_VOICES_REVISION = "48cc4f312168a83651a71485b58640f09ad4bc36";

export interface PhononVoiceSpec {
  id: string;
  file: string;
}

function voice(id: string): PhononVoiceSpec {
  return { id, file: `${id}.safetensors` };
}

/** Curated catalog voices per language; names match the desktop selector. */
export const PHONON_VOICES: Readonly<Record<PhononLanguage, Readonly<Record<string, PhononVoiceSpec>>>> = {
  en: {
    Zoey: voice("NbpkqMVS3CJeq2j8"),
    Juniper: voice("NIWIOv5vTi5eRMj8"),
    Easton: voice("LMDIYE0Oa377Qh6Z"),
    Micah: voice("40QrMVgAxFiUnP9f"),
  },
  es: {
    Noa: voice("b6FvJAiokjdqIti4"),
    "Lucía-Sol": voice("3p0eIGbkmny71GlA"),
    Iker: voice("t-_TS1e-0GzDAX02"),
    Marcos: voice("jvPx8j8zLGQ3utZz"),
  },
  fr: {
    Noémie: voice("FXxJ9mANRq6BCTX5"),
    Coralie: voice("ZeSg853xFACESHHI"),
    Augustin: voice("Tek4tJXiX6_yvXq7"),
    Arnaud: voice("aXMVwiUhITMrwPzd"),
  },
  de: {
    Nele: voice("2A2fFf8SkDEJ8nzx"),
    Jette: voice("4Mn9VfG2wsLLEzi5"),
    Anton: voice("3ZKKapPOvuWFcw9f"),
    Mirko: voice("Xn9xDzqSSr4xGTNg"),
  },
  pt: {
    "Manuela-Lu": voice("KgC2Nqnjj48NUiyV"),
    Isadora: voice("CtNvKUUMrx1h56ih"),
    Davi: voice("NuUr_x5V90hSHzCJ"),
    Igor: voice("l7520SIXi14iEamd"),
  },
};

function normalizeVoiceName(name: string): string {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export function phononVoiceSpec(language: string, name: string): PhononVoiceSpec | undefined {
  if (!isPhononLanguage(language)) return undefined;
  const wanted = normalizeVoiceName(name.trim());
  if (wanted === "") return undefined;
  for (const [label, spec] of Object.entries(PHONON_VOICES[language])) {
    if (normalizeVoiceName(label) === wanted) return spec;
  }
  return undefined;
}

/** The closest language and voice this engine has: a saved choice it does not know, from a
 *  regional code or another engine, must not leave the person without audio. */
export function phononChoice(language: string, voice: string): { language: PhononLanguage; voice: string } {
  const base = language.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  const known = isPhononLanguage(base) ? base : "en";
  return { language: known, voice: phononVoiceSpec(known, voice) === undefined ? "" : voice.trim() };
}

export function phononVoiceNames(language: string): string[] {
  return isPhononLanguage(language) ? Object.keys(PHONON_VOICES[language]) : [];
}
