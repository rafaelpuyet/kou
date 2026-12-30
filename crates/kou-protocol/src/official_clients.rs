//! Official clients on the server's computer, run with the plan signed in there.
use serde::{Deserialize, Serialize};
/// An official client on the server's computer that Kou runs with the plan signed in there.
/// Credentials, account and client output never travel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialClient {
    pub id: String,
    pub label: String,
    pub installed: bool,
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OfficialClientsResponse {
    pub clients: Vec<OfficialClient>,
}

/// `PUT /clients/:id`. It answers the changed client, or 400 with an `OfficialClientError`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfficialClientPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OfficialClientError {
    NotInstalled,
    SignedOut,
    NameTaken,
}

impl OfficialClientError {
    pub fn as_str(self) -> &'static str {
        match self {
            OfficialClientError::NotInstalled => "not_installed",
            OfficialClientError::SignedOut => "signed_out",
            OfficialClientError::NameTaken => "name_taken",
        }
    }
}

/// One of the periods a plan is limited by.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanWindow {
    /// Length of the period: 300 is five hours and 10080 a week.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minutes: Option<u64>,
    /// What it covers, when it is not the whole plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub used_percent: serde_json::Number,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
}

/// `GET /clients/limits`: how much is left of each plan in use.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanLimits {
    pub id: String,
    /// The plan, as the service names it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// Absent when the client could not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows: Option<Vec<PlanWindow>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanLimitsResponse {
    pub clients: Vec<PlanLimits>,
}
