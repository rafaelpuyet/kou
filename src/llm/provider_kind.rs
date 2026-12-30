//! The provider kinds the wire layer speaks: native OpenAI, compatible endpoints and the
//! subscription responses dialect.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    Openai,
    OpenaiCompatible,
    OpenaiResponses,
    OfficialClient,
}

impl ProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderKind::Openai => "openai",
            ProviderKind::OpenaiCompatible => "openai-compatible",
            ProviderKind::OpenaiResponses => "openai-responses",
            ProviderKind::OfficialClient => "official-client",
        }
    }
}

pub fn pick_kind(name: &str, base_url: &str) -> ProviderKind {
    if name.trim().eq_ignore_ascii_case("openai") {
        return ProviderKind::Openai;
    }
    let base = base_url.trim();
    if base.is_empty() {
        return ProviderKind::OpenaiCompatible;
    }
    if base.contains("api.openai.com") {
        ProviderKind::Openai
    } else {
        ProviderKind::OpenaiCompatible
    }
}
