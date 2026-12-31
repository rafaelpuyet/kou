pub const PHONON_RELEASE: &str = "0.9.0";

pub const PHONON_LANGUAGES: &[&str] = &["en", "es", "fr", "de", "pt"];

pub fn is_phonon_language(value: &str) -> bool {
    PHONON_LANGUAGES.contains(&value)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhononRuntimeRelease {
    pub archive: &'static str,
    pub dir: &'static str,
    pub binary: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

const WIN_X64: PhononRuntimeRelease = PhononRuntimeRelease {
    archive: "ptts-0.9.0-x86_64-pc-windows-msvc.zip",
    dir: "ptts-0.9.0-x86_64-pc-windows-msvc",
    binary: "ptts.exe",
    bytes: 8_032_606,
    sha256: "54777696db0cf87a2e25ce2f2b8a217d08193739f9bee7f1250250fb69f66ebb",
};
const LINUX_X64: PhononRuntimeRelease = PhononRuntimeRelease {
    archive: "ptts-0.9.0-x86_64-unknown-linux-gnu.tar.gz",
    dir: "ptts-0.9.0-x86_64-unknown-linux-gnu",
    binary: "ptts",
    bytes: 9_604_141,
    sha256: "29ef8439d772bc67420f51279647fa6491bab4abac8c1e68de61a09b498bfdec",
};
const LINUX_ARM64: PhononRuntimeRelease = PhononRuntimeRelease {
    archive: "ptts-0.9.0-aarch64-unknown-linux-gnu.tar.gz",
    dir: "ptts-0.9.0-aarch64-unknown-linux-gnu",
    binary: "ptts",
    bytes: 9_291_174,
    sha256: "b463a12780c40ca01636352bf76caa5dd9fb0e461a3d048ff3e5451ee4c1cd39",
};
const DARWIN_ARM64: PhononRuntimeRelease = PhononRuntimeRelease {
    archive: "ptts-0.9.0-aarch64-apple-darwin.tar.gz",
    dir: "ptts-0.9.0-aarch64-apple-darwin",
    binary: "ptts",
    bytes: 8_739_553,
    sha256: "18acf6351ddee4c8aa91459a2844319276b2c619c1cd35cbd647920f0d34b01a",
};
const DARWIN_X64: PhononRuntimeRelease = PhononRuntimeRelease {
    archive: "ptts-0.9.0-x86_64-apple-darwin.tar.gz",
    dir: "ptts-0.9.0-x86_64-apple-darwin",
    binary: "ptts",
    bytes: 8_975_610,
    sha256: "ecc81d6f3a5b5ef2427a2ddf7a3e08a2dc652944f07740fea9f6138578bd6d07",
};

pub fn phonon_runtime_release(platform: &str, arch: &str) -> Option<&'static PhononRuntimeRelease> {
    match (platform, arch) {
        ("win32", "x64") => Some(&WIN_X64),
        ("linux", "x64") => Some(&LINUX_X64),
        ("linux", "arm64") => Some(&LINUX_ARM64),
        ("darwin", "arm64") => Some(&DARWIN_ARM64),
        ("darwin", "x64") => Some(&DARWIN_X64),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhononModelFile {
    pub name: &'static str,
    pub bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhononModelSpec {
    pub repo: &'static str,
    pub revision: &'static str,
    pub size_mb: u32,
    pub files: &'static [PhononModelFile],
}

const CONFIG_BYTES: u64 = 4_634;
const WEIGHTS_BYTES: u64 = 74_553_568;
const DEFAULT_VOICE_BYTES: u64 = 256_136;

const EN_FILES: &[PhononModelFile] = &[
    PhononModelFile {
        name: "config.json",
        bytes: CONFIG_BYTES,
    },
    PhononModelFile {
        name: "tokenizer.json",
        bytes: 277_967,
    },
    PhononModelFile {
        name: "model.q8.gguf",
        bytes: WEIGHTS_BYTES,
    },
    PhononModelFile {
        name: "default-voice.safetensors",
        bytes: DEFAULT_VOICE_BYTES,
    },
];
const ES_FILES: &[PhononModelFile] = &[
    PhononModelFile {
        name: "config.json",
        bytes: CONFIG_BYTES,
    },
    PhononModelFile {
        name: "tokenizer.json",
        bytes: 278_837,
    },
    PhononModelFile {
        name: "model.q8.gguf",
        bytes: WEIGHTS_BYTES,
    },
    PhononModelFile {
        name: "default-voice.safetensors",
        bytes: DEFAULT_VOICE_BYTES,
    },
];
const FR_FILES: &[PhononModelFile] = &[
    PhononModelFile {
        name: "config.json",
        bytes: CONFIG_BYTES,
    },
    PhononModelFile {
        name: "tokenizer.json",
        bytes: 277_749,
    },
    PhononModelFile {
        name: "model.q8.gguf",
        bytes: WEIGHTS_BYTES,
    },
    PhononModelFile {
        name: "default-voice.safetensors",
        bytes: DEFAULT_VOICE_BYTES,
    },
];
const DE_FILES: &[PhononModelFile] = &[
    PhononModelFile {
        name: "config.json",
        bytes: CONFIG_BYTES,
    },
    PhononModelFile {
        name: "tokenizer.json",
        bytes: 278_111,
    },
    PhononModelFile {
        name: "model.q8.gguf",
        bytes: WEIGHTS_BYTES,
    },
    PhononModelFile {
        name: "default-voice.safetensors",
        bytes: DEFAULT_VOICE_BYTES,
    },
];
const PT_FILES: &[PhononModelFile] = &[
    PhononModelFile {
        name: "config.json",
        bytes: CONFIG_BYTES,
    },
    PhononModelFile {
        name: "tokenizer.json",
        bytes: 279_034,
    },
    PhononModelFile {
        name: "model.q8.gguf",
        bytes: WEIGHTS_BYTES,
    },
    PhononModelFile {
        name: "default-voice.safetensors",
        bytes: DEFAULT_VOICE_BYTES,
    },
];

const EN_MODEL: PhononModelSpec = PhononModelSpec {
    repo: "ldenoue/phonon-40m-en",
    revision: "d6bddbc82c1674cc3fdf81f164fd239687f0e54d",
    size_mb: 75,
    files: EN_FILES,
};
const ES_MODEL: PhononModelSpec = PhononModelSpec {
    repo: "ldenoue/phonon-40m-es",
    revision: "accdd9f449d31108c24bab0ba122dab61f0ec7f0",
    size_mb: 75,
    files: ES_FILES,
};
const FR_MODEL: PhononModelSpec = PhononModelSpec {
    repo: "ldenoue/phonon-40m-fr",
    revision: "2aa111b62e40b3a4411d3b3892bfff3bea7bdffb",
    size_mb: 75,
    files: FR_FILES,
};
const DE_MODEL: PhononModelSpec = PhononModelSpec {
    repo: "ldenoue/phonon-40m-de",
    revision: "2b1b7b73dc7f7de43a9468eb4f29c17398c878a2",
    size_mb: 75,
    files: DE_FILES,
};
const PT_MODEL: PhononModelSpec = PhononModelSpec {
    repo: "ldenoue/phonon-40m-pt",
    revision: "9bb5b952dc8643cc4bba2854271bd3a00666bdf6",
    size_mb: 75,
    files: PT_FILES,
};

pub fn phonon_model_spec(language: &str) -> Result<&'static PhononModelSpec, String> {
    match language {
        "en" => Ok(&EN_MODEL),
        "es" => Ok(&ES_MODEL),
        "fr" => Ok(&FR_MODEL),
        "de" => Ok(&DE_MODEL),
        "pt" => Ok(&PT_MODEL),
        _ => Err(format!(
            "local Phonon voice does not support language \"{language}\" (supported: {})",
            PHONON_LANGUAGES.join(", ")
        )),
    }
}

pub const PHONON_VOICES_REPO: &str = "gradium/phonon-voices";
pub const PHONON_VOICES_REVISION: &str = "48cc4f312168a83651a71485b58640f09ad4bc36";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhononVoiceSpec {
    pub id: &'static str,
    pub file: String,
}

const EN_VOICES: &[(&str, &str)] = &[
    ("Zoey", "NbpkqMVS3CJeq2j8"),
    ("Juniper", "NIWIOv5vTi5eRMj8"),
    ("Easton", "LMDIYE0Oa377Qh6Z"),
    ("Micah", "40QrMVgAxFiUnP9f"),
];
const ES_VOICES: &[(&str, &str)] = &[
    ("Noa", "b6FvJAiokjdqIti4"),
    ("Lucía-Sol", "3p0eIGbkmny71GlA"),
    ("Iker", "t-_TS1e-0GzDAX02"),
    ("Marcos", "jvPx8j8zLGQ3utZz"),
];
const FR_VOICES: &[(&str, &str)] = &[
    ("Noémie", "FXxJ9mANRq6BCTX5"),
    ("Coralie", "ZeSg853xFACESHHI"),
    ("Augustin", "Tek4tJXiX6_yvXq7"),
    ("Arnaud", "aXMVwiUhITMrwPzd"),
];
const DE_VOICES: &[(&str, &str)] = &[
    ("Nele", "2A2fFf8SkDEJ8nzx"),
    ("Jette", "4Mn9VfG2wsLLEzi5"),
    ("Anton", "3ZKKapPOvuWFcw9f"),
    ("Mirko", "Xn9xDzqSSr4xGTNg"),
];
const PT_VOICES: &[(&str, &str)] = &[
    ("Manuela-Lu", "KgC2Nqnjj48NUiyV"),
    ("Isadora", "CtNvKUUMrx1h56ih"),
    ("Davi", "NuUr_x5V90hSHzCJ"),
    ("Igor", "l7520SIXi14iEamd"),
];

fn voice_catalog(language: &str) -> Option<&'static [(&'static str, &'static str)]> {
    match language {
        "en" => Some(EN_VOICES),
        "es" => Some(ES_VOICES),
        "fr" => Some(FR_VOICES),
        "de" => Some(DE_VOICES),
        "pt" => Some(PT_VOICES),
        _ => None,
    }
}

fn fold_char(character: char) -> Option<char> {
    Some(match character {
        'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' => 'a',
        'é' | 'è' | 'ê' | 'ë' => 'e',
        'í' | 'ì' | 'î' | 'ï' => 'i',
        'ó' | 'ò' | 'ô' | 'ö' | 'õ' => 'o',
        'ú' | 'ù' | 'û' | 'ü' => 'u',
        'ñ' => 'n',
        'ç' => 'c',
        'ý' | 'ÿ' => 'y',
        _ => return None,
    })
}

fn normalize_voice_name(name: &str) -> String {
    name.chars()
        .filter(|character| !('\u{0300}'..='\u{036f}').contains(character))
        .flat_map(|character| character.to_lowercase())
        .map(|character| fold_char(character).unwrap_or(character))
        .collect()
}

pub fn phonon_voice_spec(language: &str, name: &str) -> Option<PhononVoiceSpec> {
    let catalog = voice_catalog(language)?;
    let wanted = normalize_voice_name(name.trim());
    if wanted.is_empty() {
        return None;
    }
    catalog
        .iter()
        .find(|(label, _)| normalize_voice_name(label) == wanted)
        .map(|(_, id)| PhononVoiceSpec {
            id,
            file: format!("{id}.safetensors"),
        })
}

/// The closest language and voice this engine has: a saved choice it does not know, from a
/// regional code or another engine, must not leave the person without audio.
pub fn phonon_choice(language: &str, voice: &str) -> (String, String) {
    let base = language
        .trim()
        .to_lowercase()
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_owned();
    let known = if is_phonon_language(&base) {
        base
    } else {
        "en".to_owned()
    };
    let selected = if phonon_voice_spec(&known, voice).is_some() {
        voice.trim().to_owned()
    } else {
        String::new()
    };
    (known, selected)
}

pub fn phonon_voice_names(language: &str) -> Vec<String> {
    voice_catalog(language)
        .map(|catalog| {
            catalog
                .iter()
                .map(|(label, _)| (*label).to_owned())
                .collect()
        })
        .unwrap_or_default()
}
