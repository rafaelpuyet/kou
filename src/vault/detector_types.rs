use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FieldType {
    Identifier,
    Password,
    CardNumber,
    CardExpiry,
    CardCvv,
}

impl FieldType {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "identifier" => Some(Self::Identifier),
            "password" => Some(Self::Password),
            "card-number" => Some(Self::CardNumber),
            "card-expiry" => Some(Self::CardExpiry),
            "card-cvv" => Some(Self::CardCvv),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Identifier => "identifier",
            Self::Password => "password",
            Self::CardNumber => "card-number",
            Self::CardExpiry => "card-expiry",
            Self::CardCvv => "card-cvv",
        }
    }
}

impl std::fmt::Display for FieldType {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectOption {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedField {
    pub selector: String,
    pub field_type: FieldType,
    pub input_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<SelectOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part: Option<ExpiryPart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExpiryPart {
    Month,
    Year,
}

fn default_shown() -> bool {
    true
}

fn default_max_length() -> i64 {
    -1
}

/// Raw facts about one input/select, plus the browser snapshot facts used by location: whether
/// it is really visible and where its form posts. No value is ever part of a snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawField {
    pub selector: String,
    pub tag: String,
    #[serde(rename = "type")]
    pub input_type: String,
    pub autocomplete: String,
    pub name: String,
    pub id: String,
    pub placeholder: String,
    pub pattern: String,
    #[serde(default)]
    pub options: Vec<SelectOption>,
    #[serde(default = "default_max_length")]
    pub max_length: i64,
    #[serde(default)]
    pub form: i32,
    #[serde(default = "default_shown")]
    pub shown: bool,
    #[serde(default)]
    pub sends: Vec<String>,
}

impl Default for RawField {
    fn default() -> Self {
        RawField {
            selector: String::new(),
            tag: "input".to_owned(),
            input_type: "text".to_owned(),
            autocomplete: String::new(),
            name: String::new(),
            id: String::new(),
            placeholder: String::new(),
            pattern: String::new(),
            options: Vec::new(),
            max_length: -1,
            form: 0,
            shown: true,
            sends: Vec::new(),
        }
    }
}

/// What the classifier sees: what the page declares, never a value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldFacts {
    pub index: usize,
    pub tag: String,
    #[serde(rename = "type")]
    pub input_type: String,
    pub autocomplete: String,
    pub name: String,
    pub id: String,
    pub placeholder: String,
    pub pattern: String,
    pub options: Vec<SelectOption>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedFields {
    pub raw: Vec<RawField>,
    pub types: Vec<Option<FieldType>>,
}
