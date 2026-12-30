//! Message shapes shared by the codemode host bridge and the JavaScript sandbox.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodemodeManifest {
    pub core: Vec<String>,
    pub servers: BTreeMap<String, Vec<String>>,
}

/// JSON envelope the sandbox parses around every host tool call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostEnvelope {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl HostEnvelope {
    pub fn ok(value: Value) -> Self {
        HostEnvelope {
            ok: true,
            value: Some(value),
            error: None,
        }
    }

    pub fn error(error: impl Into<String>) -> Self {
        HostEnvelope {
            ok: false,
            value: None,
            error: Some(error.into()),
        }
    }

    pub fn into_json(self) -> String {
        serde_json::to_string(&self).unwrap_or_else(|_| {
            r#"{"ok":false,"error":"codemode host reply could not be serialized"}"#.to_owned()
        })
    }
}
