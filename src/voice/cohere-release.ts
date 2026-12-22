export const COHERE_NANO_MODEL = "cohere-transcribe-2.0-nano";
export const COHERE_BIG_MODEL = "cohere-transcribe-2.0";

export interface CohereLocalModel {
  repo: string;
  revision: string;
  decoder: string;
  decoderBytes: number;
  mmproj: string;
  mmprojBytes: number;
  /** Rough download size shown in the UI. */
  sizeMb: number;
}

export const COHERE_LOCAL_MODELS: Readonly<Record<string, CohereLocalModel>> = {
  [COHERE_NANO_MODEL]: {
    repo: "ggml-org/cohere-transcribe-2.0-nano-GGUF",
    revision: "5f9f904d20e6f5184dbf8458400d4782dc272b58",
    decoder: "cohere-transcribe-2.0-nano-Q8_0.gguf",
    decoderBytes: 89_563_136,
    mmproj: "mmproj-cohere-transcribe-2.0-nano-Q8_0.gguf",
    mmprojBytes: 383_457_888,
    sizeMb: 500,
  },
  [COHERE_BIG_MODEL]: {
    repo: "ggml-org/cohere-transcribe-2.0-GGUF",
    revision: "85835b317ef5a84e574b0fc0bce3e9bb11880f84",
    decoder: "cohere-transcribe-2.0-Q8_0.gguf",
    decoderBytes: 160_928_096,
    mmproj: "mmproj-cohere-transcribe-2.0-Q8_0.gguf",
    mmprojBytes: 2_105_130_240,
    sizeMb: 2200,
  },
};

export function isCohereLocalModel(model: string): boolean {
  return Object.hasOwn(COHERE_LOCAL_MODELS, model);
}

export function modelSpec(model: string): CohereLocalModel {
  if (!isCohereLocalModel(model)) throw new Error(`unknown local STT model "${model}"`);
  return COHERE_LOCAL_MODELS[model]!;
}

export const LLAMA_RELEASE = "b13385";

export type RuntimeVariant = "cpu" | "vulkan";

export interface RuntimeRelease {
  archive: string;
  binary: string;
  archiveBytes: number;
  sha256: string;
  /** Directory under the model cache; CPU keeps the historical name for existing installs. */
  dir: string;
}

const RELEASES: Readonly<Record<string, { cpu: RuntimeRelease; vulkan?: RuntimeRelease }>> = {
  "win32-x64": {
    cpu: {
      archive: `llama-${LLAMA_RELEASE}-bin-win-cpu-x64.zip`,
      binary: "llama-server.exe",
      archiveBytes: 27_542_803,
      sha256: "151375d72b371fdc4b8eb3c888eae307a38db0a0e37b75c33dfb552edd80ff59",
      dir: `llama-${LLAMA_RELEASE}`,
    },
    vulkan: {
      archive: `llama-${LLAMA_RELEASE}-bin-win-vulkan-x64.zip`,
      binary: "llama-server.exe",
      archiveBytes: 30_794_111,
      sha256: "ac22c05456292832788abea7e6f904e540d4dd3051be223dee4287c86ba3916e",
      dir: `llama-${LLAMA_RELEASE}-vulkan`,
    },
  },
  "linux-x64": {
    cpu: {
      archive: `llama-${LLAMA_RELEASE}-bin-ubuntu-x64.tar.gz`,
      binary: "llama-server",
      archiveBytes: 24_611_301,
      sha256: "a2c21b2991bfeb288d178a7d8ec14ccdf015a8efed5705d1284b659fa1b4f687",
      dir: `llama-${LLAMA_RELEASE}`,
    },
  },
  "linux-arm64": {
    cpu: {
      archive: `llama-${LLAMA_RELEASE}-bin-ubuntu-arm64.tar.gz`,
      binary: "llama-server",
      archiveBytes: 20_009_434,
      sha256: "6f23a6aa79f82314ac46ea9d2e9bd723a3ed15a5a789d01380caa694c8fc1902",
      dir: `llama-${LLAMA_RELEASE}`,
    },
  },
  "darwin-arm64": {
    cpu: {
      archive: `llama-${LLAMA_RELEASE}-bin-macos-arm64.tar.gz`,
      binary: "llama-server",
      archiveBytes: 17_713_295,
      sha256: "7452697d8b16dade819838c5c66aa9b71da2b31a6db9208ccbb06eaed6454d25",
      dir: `llama-${LLAMA_RELEASE}`,
    },
  },
};

export function runtimeRelease(
  platform: NodeJS.Platform,
  variant: RuntimeVariant,
  arch: string = process.arch,
): RuntimeRelease {
  // Windows on ARM runs the x64 build under emulation.
  const target = platform === "win32" ? "win32-x64" : `${platform}-${arch}`;
  const release = RELEASES[target]?.[variant];
  if (release === undefined) {
    throw new Error(
      variant === "vulkan"
        ? `local Cohere STT GPU runtime is not available on ${target}`
        : `local Cohere STT is not available on ${target}`,
    );
  }
  return release;
}

export function cohereServerArgs(opts: {
  decoderPath: string;
  mmprojPath: string;
  port: number;
  threads: number;
  variant: RuntimeVariant;
}): string[] {
  return [
    "-m",
    opts.decoderPath,
    "--mmproj",
    opts.mmprojPath,
    "--host",
    "127.0.0.1",
    "--port",
    String(opts.port),
    "-t",
    String(opts.threads),
    ...(opts.variant === "vulkan" ? ["-ngl", "99"] : []),
  ];
}

/** `llama-server --list-devices` prints one line per usable device, e.g. `  Vulkan0: NVIDIA…`. */
export function listsVulkanDevice(output: string): boolean {
  return /\bVulkan\d+\s*:/.test(output);
}

