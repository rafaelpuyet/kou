pub const COHERE_NANO_MODEL: &str = "cohere-transcribe-2.0-nano";
pub const COHERE_BIG_MODEL: &str = "cohere-transcribe-2.0";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CohereLocalModel {
    pub repo: &'static str,
    pub revision: &'static str,
    pub decoder: &'static str,
    pub decoder_bytes: u64,
    pub mmproj: &'static str,
    pub mmproj_bytes: u64,
    /// Rough download size shown in the UI.
    pub size_mb: u32,
}

const NANO: CohereLocalModel = CohereLocalModel {
    repo: "ggml-org/cohere-transcribe-2.0-nano-GGUF",
    revision: "5f9f904d20e6f5184dbf8458400d4782dc272b58",
    decoder: "cohere-transcribe-2.0-nano-Q8_0.gguf",
    decoder_bytes: 89_563_136,
    mmproj: "mmproj-cohere-transcribe-2.0-nano-Q8_0.gguf",
    mmproj_bytes: 383_457_888,
    size_mb: 500,
};

const BIG: CohereLocalModel = CohereLocalModel {
    repo: "ggml-org/cohere-transcribe-2.0-GGUF",
    revision: "85835b317ef5a84e574b0fc0bce3e9bb11880f84",
    decoder: "cohere-transcribe-2.0-Q8_0.gguf",
    decoder_bytes: 160_928_096,
    mmproj: "mmproj-cohere-transcribe-2.0-Q8_0.gguf",
    mmproj_bytes: 2_105_130_240,
    size_mb: 2200,
};

pub const COHERE_LOCAL_MODELS: &[(&str, CohereLocalModel)] =
    &[(COHERE_NANO_MODEL, NANO), (COHERE_BIG_MODEL, BIG)];

pub fn is_cohere_local_model(model: &str) -> bool {
    COHERE_LOCAL_MODELS.iter().any(|(id, _)| *id == model)
}

pub fn model_spec(model: &str) -> Result<CohereLocalModel, String> {
    COHERE_LOCAL_MODELS
        .iter()
        .find(|(id, _)| *id == model)
        .map(|(_, spec)| *spec)
        .ok_or_else(|| format!("unknown local STT model \"{model}\""))
}

pub const LLAMA_RELEASE: &str = "b13385";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeVariant {
    Cpu,
    Vulkan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuntimeRelease {
    pub archive: &'static str,
    pub binary: &'static str,
    pub archive_bytes: u64,
    pub sha256: &'static str,
    /// Directory under the model cache; CPU keeps the historical name for existing installs.
    pub dir: &'static str,
}

const WIN_CPU: RuntimeRelease = RuntimeRelease {
    archive: "llama-b13385-bin-win-cpu-x64.zip",
    binary: "llama-server.exe",
    archive_bytes: 27_542_803,
    sha256: "151375d72b371fdc4b8eb3c888eae307a38db0a0e37b75c33dfb552edd80ff59",
    dir: "llama-b13385",
};
const WIN_VULKAN: RuntimeRelease = RuntimeRelease {
    archive: "llama-b13385-bin-win-vulkan-x64.zip",
    binary: "llama-server.exe",
    archive_bytes: 30_794_111,
    sha256: "ac22c05456292832788abea7e6f904e540d4dd3051be223dee4287c86ba3916e",
    dir: "llama-b13385-vulkan",
};
const LINUX_X64: RuntimeRelease = RuntimeRelease {
    archive: "llama-b13385-bin-ubuntu-x64.tar.gz",
    binary: "llama-server",
    archive_bytes: 24_611_301,
    sha256: "a2c21b2991bfeb288d178a7d8ec14ccdf015a8efed5705d1284b659fa1b4f687",
    dir: "llama-b13385",
};
const LINUX_ARM64: RuntimeRelease = RuntimeRelease {
    archive: "llama-b13385-bin-ubuntu-arm64.tar.gz",
    binary: "llama-server",
    archive_bytes: 20_009_434,
    sha256: "6f23a6aa79f82314ac46ea9d2e9bd723a3ed15a5a789d01380caa694c8fc1902",
    dir: "llama-b13385",
};
const DARWIN_ARM64: RuntimeRelease = RuntimeRelease {
    archive: "llama-b13385-bin-macos-arm64.tar.gz",
    binary: "llama-server",
    archive_bytes: 17_713_295,
    sha256: "7452697d8b16dade819838c5c66aa9b71da2b31a6db9208ccbb06eaed6454d25",
    dir: "llama-b13385",
};

pub fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

pub fn current_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    }
}

pub fn runtime_release(
    platform: &str,
    variant: RuntimeVariant,
    arch: &str,
) -> Result<RuntimeRelease, String> {
    // Windows on ARM runs the x64 build under emulation.
    let target = if platform == "win32" {
        "win32-x64".to_owned()
    } else {
        format!("{platform}-{arch}")
    };
    let release = match (target.as_str(), variant) {
        ("win32-x64", RuntimeVariant::Cpu) => Some(WIN_CPU),
        ("win32-x64", RuntimeVariant::Vulkan) => Some(WIN_VULKAN),
        ("linux-x64", RuntimeVariant::Cpu) => Some(LINUX_X64),
        ("linux-arm64", RuntimeVariant::Cpu) => Some(LINUX_ARM64),
        ("darwin-arm64", RuntimeVariant::Cpu) => Some(DARWIN_ARM64),
        _ => None,
    };
    release.ok_or_else(|| match variant {
        RuntimeVariant::Vulkan => {
            format!("local Cohere STT GPU runtime is not available on {target}")
        }
        RuntimeVariant::Cpu => format!("local Cohere STT is not available on {target}"),
    })
}

pub struct CohereServerArgs {
    pub decoder_path: String,
    pub mmproj_path: String,
    pub port: u16,
    pub threads: usize,
    pub variant: RuntimeVariant,
}

pub fn cohere_server_args(opts: &CohereServerArgs) -> Vec<String> {
    let mut args = vec![
        "-m".to_owned(),
        opts.decoder_path.clone(),
        "--mmproj".to_owned(),
        opts.mmproj_path.clone(),
        "--host".to_owned(),
        "127.0.0.1".to_owned(),
        "--port".to_owned(),
        opts.port.to_string(),
        "-t".to_owned(),
        opts.threads.to_string(),
    ];
    if opts.variant == RuntimeVariant::Vulkan {
        args.push("-ngl".to_owned());
        args.push("99".to_owned());
    }
    args
}

/// `llama-server --list-devices` prints one line per usable device, e.g. `  Vulkan0: NVIDIA…`.
pub fn lists_vulkan_device(output: &str) -> bool {
    let pattern = regex::Regex::new(r"\bVulkan\d+\s*:").expect("valid Vulkan device regex");
    pattern.is_match(output)
}
