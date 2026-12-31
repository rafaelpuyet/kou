use std::fs;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::llm::model_media::MediaModality;
use crate::tools::context::{MAX_IMAGE_BYTES, MAX_MEDIA_BYTES};
use crate::tools::image_info::{sniff_image, unsupported_for_vision};
use crate::tools::media::{
    MediaRef, is_audio_input_supported, is_document_input_supported, media_kind, supports_modality,
    with_media_object,
};
use crate::tools::registry::{Tool, ToolError, ToolOutput};

use super::paths::display_path;
use super::text::{
    MAX_FILE_CHARS, detect_line_ending, environment_line_ending, sha256_hex, truncate,
    with_line_ending,
};
use super::{Shared, fuzzy_edit::apply_fuzzy_edit, ok_json, optional_positive_int, string_field};

fn read_for_rewrite(abs: &std::path::Path, path: &str) -> Result<String, ToolError> {
    let bytes =
        fs::read(abs).map_err(|error| ToolError::Failed(format!("cannot read {path}: {error}")))?;
    String::from_utf8(bytes).map_err(|_| {
        ToolError::Failed(format!(
            "file is not valid UTF-8: {path}; it was left untouched. Convert it to UTF-8 first, or change it with a tool that knows its encoding"
        ))
    })
}

fn keep_bom(previous: &str, next: String) -> String {
    if previous.starts_with('\u{FEFF}') && !next.starts_with('\u{FEFF}') {
        format!("\u{FEFF}{next}")
    } else {
        next
    }
}

pub(crate) struct ReadTool {
    pub(crate) shared: Shared,
}

impl Tool for ReadTool {
    fn name(&self) -> &str {
        "read"
    }

    fn description(&self) -> String {
        "Reads a file (path relative to DATA_DIR or absolute). Text files return their content; images, audio, video and PDF documents are attached to the conversation when the active model supports that modality. For large text files, read a line range with offset (1-based) and limit (max lines) instead of using the shell.".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "minLength": 1, "description": "Path relative to DATA_DIR or absolute"},
                "offset": {"type": "integer", "minimum": 1, "maximum": 9007199254740991u64, "description": "First line to read (1-based, default 1)"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 9007199254740991u64, "description": "Maximum number of lines to return"}
            },
            "required": ["path"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let input_path = string_field(&args, "path")?;
            if input_path.is_empty() {
                return Err(ToolError::Failed("path must not be empty".to_owned()));
            }
            let offset = optional_positive_int(&args, "offset")?;
            let limit = optional_positive_int(&args, "limit")?;
            let abs = self.shared.resolve_readable(input_path)?;
            let mime = crate::session::media_type(&abs.to_string_lossy());
            let kind = media_kind(&mime);
            let capabilities = self.shared.capabilities();
            if kind == crate::tools::media::MediaKind::Image {
                let size = fs::metadata(&abs)
                    .map_err(|error| ToolError::Failed(error.to_string()))?
                    .len();
                if size > MAX_IMAGE_BYTES as u64 {
                    return Err(ToolError::Failed(format!("image too large: {size} bytes")));
                }
                let bytes =
                    fs::read(&abs).map_err(|error| ToolError::Failed(open_error(&error, &abs)))?;
                let info = sniff_image(&bytes);
                if info.mime.is_empty() {
                    let label = abs
                        .file_name()
                        .and_then(|name| name.to_str())
                        .filter(|name| !name.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| display_path(&abs));
                    return Err(ToolError::Failed(format!("unsupported image: {label}")));
                }
                if let Some(reason) = unsupported_for_vision(&info) {
                    return ok_json(json!({
                        "path": input_path,
                        "mime": info.mime,
                        "bytes": bytes.len(),
                        "note": reason,
                    }));
                }
                if !supports_modality(capabilities.as_ref(), MediaModality::Image) {
                    return Err(ToolError::Failed(format!(
                        "image input is not supported by the active model ({})",
                        info.mime
                    )));
                }
                let real = display_path(&abs);
                return ok_json(with_media_object(
                    media_object(input_path, &info.mime, bytes.len() as u64),
                    &[MediaRef {
                        path: real,
                        mime: info.mime.clone(),
                    }],
                ));
            }
            if matches!(
                kind,
                crate::tools::media::MediaKind::Audio
                    | crate::tools::media::MediaKind::Video
                    | crate::tools::media::MediaKind::Document
            ) {
                let modality = match kind {
                    crate::tools::media::MediaKind::Audio => MediaModality::Audio,
                    crate::tools::media::MediaKind::Video => MediaModality::Video,
                    _ => MediaModality::Document,
                };
                if !supports_modality(capabilities.as_ref(), modality) {
                    return Err(ToolError::Failed(format!(
                        "{} input is not supported by the active model ({mime})",
                        kind.as_str()
                    )));
                }
                if kind == crate::tools::media::MediaKind::Audio && !is_audio_input_supported(&mime)
                {
                    return Err(ToolError::Failed(format!(
                        "audio input format is not supported ({mime}); use wav or mp3"
                    )));
                }
                if kind == crate::tools::media::MediaKind::Document
                    && !is_document_input_supported(&mime)
                {
                    return Err(ToolError::Failed(format!(
                        "document input format is not supported ({mime}); use PDF"
                    )));
                }
                let size = fs::metadata(&abs)
                    .map_err(|error| ToolError::Failed(error.to_string()))?
                    .len();
                if size > MAX_MEDIA_BYTES as u64 {
                    return Err(ToolError::Failed(format!(
                        "{} too large: {size} bytes",
                        kind.as_str()
                    )));
                }
                let real = display_path(&abs);
                return ok_json(with_media_object(
                    media_object(input_path, &mime, size),
                    &[MediaRef {
                        path: real,
                        mime: mime.clone(),
                    }],
                ));
            }
            let bytes =
                fs::read(&abs).map_err(|error| ToolError::Failed(open_error(&error, &abs)))?;
            let content = String::from_utf8_lossy(&bytes).into_owned();
            self.shared
                .remember_read(&abs, sha256_hex(content.as_bytes()));

            if offset.is_none() && limit.is_none() {
                return ok_json(json!({
                    "path": input_path,
                    "content": truncate(&content, MAX_FILE_CHARS),
                }));
            }
            let lines: Vec<&str> = content.split('\n').collect();
            let offset = offset.unwrap_or(1);
            let start = offset - 1;
            let selected: Vec<&str> = if start >= lines.len() {
                Vec::new()
            } else {
                let end = limit
                    .map(|limit| start.saturating_add(limit))
                    .unwrap_or(lines.len())
                    .min(lines.len());
                lines[start..end].to_vec()
            };
            ok_json(json!({
                "path": input_path,
                "content": truncate(&selected.join("\n"), MAX_FILE_CHARS),
                "range": {
                    "offset": offset,
                    "lines": selected.len(),
                    "totalLines": lines.len(),
                },
            }))
        })
    }
}

fn media_object(path: &str, mime: &str, bytes: u64) -> serde_json::Map<String, Value> {
    let mut object = serde_json::Map::new();
    object.insert("path".to_owned(), json!(path));
    object.insert("mime".to_owned(), json!(mime));
    object.insert("bytes".to_owned(), json!(bytes));
    object
}

pub(crate) struct WriteTool {
    pub(crate) shared: Shared,
}

impl Tool for WriteTool {
    fn name(&self) -> &str {
        "write"
    }

    fn description(&self) -> String {
        "Writes a text file (path relative to DATA_DIR or absolute). Replacing an existing one requires having read it first and it being unchanged on disk since.".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "minLength": 1, "description": "Path relative to DATA_DIR or absolute"},
                "content": {"type": "string", "description": "Content to write"}
            },
            "required": ["path", "content"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let input_path = string_field(&args, "path")?;
            if input_path.is_empty() {
                return Err(ToolError::Failed("path must not be empty".to_owned()));
            }
            let input_content = string_field(&args, "content")?;
            let abs = self.shared.resolve_writable(input_path)?;
            let _lock = self.shared.lock_file();

            let existing = fs::metadata(&abs).ok();
            let mut previous: Option<String> = None;
            if existing.is_some() {
                let Some(read_hash) = self.shared.read_hash(&abs) else {
                    return Err(ToolError::Failed(format!(
                        "file already exists: {input_path}; read it first, merge your changes, then write again"
                    )));
                };
                let before = read_for_rewrite(&abs, input_path)?;
                if sha256_hex(before.as_bytes()) != read_hash {
                    return Err(ToolError::Failed(format!(
                        "file changed on disk since it was read: {input_path}; read it again, merge your changes, then write again"
                    )));
                }
                previous = Some(before);
            }

            let eol =
                detect_line_ending(previous.as_deref().unwrap_or(""), environment_line_ending());
            let content = keep_bom(
                previous.as_deref().unwrap_or(""),
                with_line_ending(input_content, eol),
            );
            self.shared.save(&abs, input_path, &content)?;
            ok_json(json!({
                "path": input_path,
                "bytes": content.len(),
            }))
        })
    }
}

pub(crate) struct EditTool {
    pub(crate) shared: Shared,
}

impl Tool for EditTool {
    fn name(&self) -> &str {
        "edit"
    }

    fn description(&self) -> String {
        "Replaces text in a file with exact and fuzzy matching.".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "minLength": 1, "description": "Path relative to DATA_DIR or absolute"},
                "oldText": {"type": "string", "minLength": 1},
                "newText": {"type": "string"}
            },
            "required": ["path", "oldText", "newText"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let input_path = string_field(&args, "path")?;
            if input_path.is_empty() {
                return Err(ToolError::Failed("path must not be empty".to_owned()));
            }
            let old_text = string_field(&args, "oldText")?;
            let new_text = string_field(&args, "newText")?;
            let abs = self.shared.resolve_writable(input_path)?;
            let _lock = self.shared.lock_file();

            let content = read_for_rewrite(&abs, input_path)?;
            if self.shared.config.require_fresh_read_for_edit {
                let current_hash = sha256_hex(content.as_bytes());
                if self.shared.read_hash(&abs).as_deref() != Some(current_hash.as_str()) {
                    return Err(ToolError::Failed(format!(
                        "read the current version of {input_path} before editing it"
                    )));
                }
            }
            let result =
                apply_fuzzy_edit(&content, old_text, new_text).map_err(ToolError::Failed)?;
            let next = keep_bom(&content, result.content);
            if result.no_change {
                self.shared
                    .remember_read(&abs, sha256_hex(content.as_bytes()));
                return ok_json(json!({
                    "path": input_path,
                    "ok": true,
                    "strategy": result.strategy,
                    "no_change": true,
                }));
            }
            self.shared.save(&abs, input_path, &next)?;
            ok_json(json!({
                "path": input_path,
                "ok": true,
                "strategy": result.strategy,
            }))
        })
    }
}

/// The model reads the same words on every system, whatever language the computer speaks.
fn open_error(error: &std::io::Error, path: &std::path::Path) -> String {
    let (code, text) = match error.kind() {
        std::io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        std::io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        std::io::ErrorKind::IsADirectory => ("EISDIR", "illegal operation on a directory"),
        _ => return format!("Error: {error}"),
    };
    format!("Error: {code}: {text}, open '{}'", display_path(path))
}
