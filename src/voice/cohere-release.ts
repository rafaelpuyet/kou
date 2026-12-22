export const COHERE_NANO_MODEL = "cohere-transcribe-2.0-nano";
export const COHERE_BIG_MODEL = "cohere-transcribe-2.0";

export interface CohereLocalModel {
  repo: string;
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
    decoder: "cohere-transcribe-2.0-nano-Q8_0.gguf",
    decoderBytes: 89_563_136,
    mmproj: "mmproj-cohere-transcribe-2.0-nano-Q8_0.gguf",
    mmprojBytes: 383_457_888,
    sizeMb: 500,
  },
  [COHERE_BIG_MODEL]: {
    repo: "ggml-org/cohere-transcribe-2.0-GGUF",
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
const ARCHIVE_BYTES = 27_542_803;
const VULKAN_ARCHIVE_BYTES = 30_794_111;

export type RuntimeVariant = "cpu" | "vulkan";

export interface RuntimeRelease {
  archive: string;
  binary: string;
  archiveBytes: number;
  /** Directory under the model cache; CPU keeps the historical name for existing installs. */
  dir: string;
}

const RELEASES: Partial<Record<NodeJS.Platform, { cpu: RuntimeRelease; vulkan?: RuntimeRelease }>> = {
  win32: {
    cpu: {
      archive: `llama-${LLAMA_RELEASE}-bin-win-cpu-x64.zip`,
      binary: "llama-server.exe",
      archiveBytes: ARCHIVE_BYTES,
      dir: `llama-${LLAMA_RELEASE}`,
    },
    vulkan: {
      archive: `llama-${LLAMA_RELEASE}-bin-win-vulkan-x64.zip`,
      binary: "llama-server.exe",
      archiveBytes: VULKAN_ARCHIVE_BYTES,
      dir: `llama-${LLAMA_RELEASE}-vulkan`,
    },
  },
  linux: {
    cpu: {
      archive: `llama-${LLAMA_RELEASE}-bin-ubuntu-x64.tar.gz`,
      binary: "llama-server",
      archiveBytes: ARCHIVE_BYTES,
      dir: `llama-${LLAMA_RELEASE}`,
    },
  },
  darwin: {
    cpu: {
      archive: `llama-${LLAMA_RELEASE}-bin-macos-arm64.tar.gz`,
      binary: "llama-server",
      archiveBytes: ARCHIVE_BYTES,
      dir: `llama-${LLAMA_RELEASE}`,
    },
  },
};
export function runtimeRelease(platform: NodeJS.Platform, variant: RuntimeVariant): RuntimeRelease {
  const release = RELEASES[platform]?.[variant];
  if (release === undefined) {
    throw new Error(
      variant === "vulkan"
        ? `local Cohere STT GPU runtime is not available on ${platform}`
        : `local Cohere STT is not available on ${platform}`,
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

