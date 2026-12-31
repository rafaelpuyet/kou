//! Visible conversation entries and attachment markers parsed from user rows.
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

static USER_AUDIO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?s)^\[audio ([^\r\n]+?) (?:\(transcribed\)\]: (.*)|\(untranscribed\)\](?: (.*))?)$",
    )
    .expect("audio pattern")
});
static USER_MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[file ([^\r\n]+?) \(([^\r\n)]+)\)\]|\[audio ([^\r\n]+?) \(transcribed\)\]:[ \t]*|\[audio ([^\r\n]+?) \(untranscribed\)\][ \t]*")
        .expect("attachment pattern")
});
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]+").expect("spaces"));
static MANY_NEWLINES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n{3,}").expect("newlines"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    pub path: String,
    pub mime: String,
    pub name: String,
}

pub type AudioAttachment = Attachment;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ConversationEntry {
    User {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachment: Option<Attachment>,
        at: String,
    },
    Message {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        media: Option<Vec<String>>,
        at: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        routine: Option<String>,
    },
    Progress {
        text: String,
        tool: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        at: String,
    },
}

impl ConversationEntry {
    pub fn at(&self) -> &str {
        match self {
            ConversationEntry::User { at, .. }
            | ConversationEntry::Message { at, .. }
            | ConversationEntry::Progress { at, .. } => at,
        }
    }
}

pub fn media_type(path: &str) -> String {
    let extension = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{}", value.to_lowercase()))
        .unwrap_or_default();
    let kind = match extension.as_str() {
        ".jpg" | ".jpeg" => "image/jpeg",
        ".png" => "image/png",
        ".webp" => "image/webp",
        ".gif" => "image/gif",
        ".heic" => "image/heic",
        ".mp3" => "audio/mpeg",
        ".ogg" | ".oga" | ".opus" => "audio/ogg",
        ".m4a" => "audio/mp4",
        ".aac" => "audio/aac",
        ".wav" => "audio/wav",
        ".mp4" => "video/mp4",
        ".mov" => "video/quicktime",
        ".pdf" => "application/pdf",
        ".txt" => "text/plain; charset=utf-8",
        ".md" => "text/markdown; charset=utf-8",
        ".json" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    };
    kind.to_owned()
}

fn basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned)
        .unwrap_or_else(|| path.to_owned())
}

fn attachment(path: &str, mime: Option<&str>) -> Attachment {
    Attachment {
        path: path.to_owned(),
        mime: mime.map(str::to_owned).unwrap_or_else(|| media_type(path)),
        name: basename(path),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserAudio {
    pub text: String,
    pub attachment: AudioAttachment,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserAttachments {
    pub text: String,
    pub attachments: Vec<AudioAttachment>,
}

pub fn read_user_audio(text: &str) -> Option<UserAudio> {
    let captures = USER_AUDIO.captures(text)?;
    let path = captures.get(1)?.as_str();
    let transcript = captures.get(2).map(|value| value.as_str());
    let caption = captures.get(3).map(|value| value.as_str());
    Some(UserAudio {
        text: transcript.or(caption).unwrap_or("").to_owned(),
        attachment: attachment(path, None),
    })
}

pub fn read_user_attachments(text: &str) -> Option<UserAttachments> {
    let mut attachments = Vec::new();
    let mut rest = String::new();
    let mut last = 0usize;
    for captures in USER_MARKER.captures_iter(text) {
        let whole = captures.get(0)?;
        rest.push_str(&text[last..whole.start()]);
        last = whole.end();
        if let Some(path) = captures.get(1) {
            attachments.push(attachment(
                path.as_str(),
                captures.get(2).map(|value| value.as_str()),
            ));
        } else {
            let path = captures
                .get(3)
                .or_else(|| captures.get(4))
                .map(|value| value.as_str())
                .unwrap_or("");
            if !path.is_empty() {
                attachments.push(attachment(path, None));
            }
        }
    }
    if attachments.is_empty() {
        return None;
    }
    rest.push_str(&text[last..]);
    let collapsed = SPACES.replace_all(&rest, " ");
    let collapsed = MANY_NEWLINES.replace_all(&collapsed, "\n\n");
    Some(UserAttachments {
        text: collapsed.trim().to_owned(),
        attachments,
    })
}

pub fn read_user_attachment(text: &str) -> Option<UserAudio> {
    let parsed = read_user_attachments(text)?;
    let chosen = parsed
        .attachments
        .iter()
        .find(|item| item.mime.to_lowercase().starts_with("audio/"))
        .or_else(|| parsed.attachments.first())?
        .clone();
    Some(UserAudio {
        text: parsed.text,
        attachment: chosen,
    })
}
