//! Content parts carried inside model messages: text, legacy image URLs and media files.
use base64::Engine as _;
use serde::de::{self, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text {
        text: String,
    },
    ImageUrl {
        image_url: ImageUrl,
    },
    File {
        #[serde(rename = "mediaType")]
        media_type: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
        data: FileData,
    },
}

impl ContentPart {
    pub fn file(media_type: impl Into<String>, filename: impl Into<String>, bytes: &[u8]) -> Self {
        ContentPart::File {
            media_type: media_type.into(),
            filename: Some(filename.into()),
            data: FileData::from_bytes(bytes),
        }
    }

    pub fn file_base64(
        media_type: impl Into<String>,
        filename: impl Into<String>,
        base64: impl Into<String>,
    ) -> Self {
        ContentPart::File {
            media_type: media_type.into(),
            filename: Some(filename.into()),
            data: FileData {
                base64: base64.into(),
            },
        }
    }

    pub fn file_base64_opt(
        media_type: impl Into<String>,
        filename: Option<String>,
        base64: impl Into<String>,
    ) -> Self {
        ContentPart::File {
            media_type: media_type.into(),
            filename,
            data: FileData {
                base64: base64.into(),
            },
        }
    }
}

/// Inline file bytes, serialized as the AI SDK `{ type: "data", data: base64 }` shape.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileData {
    pub base64: String,
}

impl FileData {
    pub fn from_bytes(bytes: &[u8]) -> Self {
        FileData {
            base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        }
    }

    pub fn decode(&self) -> Option<Vec<u8>> {
        let text = self.base64.trim();
        let encoded = text
            .strip_prefix("data:")
            .and_then(|rest| rest.split_once(',').map(|(_, data)| data))
            .unwrap_or(text);
        let compact: String = encoded.chars().filter(|c| !c.is_whitespace()).collect();
        base64::engine::general_purpose::STANDARD
            .decode(compact)
            .ok()
    }
}

impl Serialize for FileData {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Tagged<'a> {
            #[serde(rename = "type")]
            kind: &'a str,
            data: &'a str,
        }
        Tagged {
            kind: "data",
            data: &self.base64,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for FileData {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FileDataVisitor;
        impl<'de> Visitor<'de> for FileDataVisitor {
            type Value = FileData;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("file data string or {type:'data',data}")
            }
            fn visit_str<E: de::Error>(self, value: &str) -> Result<FileData, E> {
                Ok(FileData {
                    base64: value.to_owned(),
                })
            }
            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<FileData, A::Error> {
                let mut data = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key == "data" {
                        let value = map.next_value::<Value>()?;
                        data = Some(match value {
                            Value::String(text) => text,
                            Value::Array(items) => {
                                let bytes: Vec<u8> = items
                                    .into_iter()
                                    .filter_map(|item| item.as_u64().map(|b| b as u8))
                                    .collect();
                                base64::engine::general_purpose::STANDARD.encode(bytes)
                            }
                            _ => String::new(),
                        });
                    } else {
                        let _ = map.next_value::<de::IgnoredAny>()?;
                    }
                }
                data.map(|base64| FileData { base64 })
                    .ok_or_else(|| de::Error::missing_field("data"))
            }
        }
        deserializer.deserialize_any(FileDataVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageUrl {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}
