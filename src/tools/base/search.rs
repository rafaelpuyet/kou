use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use regex::Regex;
use serde_json::{Value, json};

use crate::tools::registry::{Tool, ToolError, ToolOutput};

use super::paths::{display_path, glob_to_regex};
use super::text::{MAX_LINE_TEXT, truncate};
use super::{Shared, ok_json, optional_bool, optional_positive_int, string_field};

const PRUNED_DIRS: [&str; 17] = [
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".svelte-kit",
    "__pycache__",
    ".venv",
    "venv",
    "env",
    "target",
    ".idea",
    ".vscode",
    ".archive",
    "coverage",
    ".cache",
];
const MAX_BYTES_PER_FILE: u64 = 5_000_000;
const DEFAULT_SEARCH_TIMEOUT_MS: u64 = 60_000;

enum Matcher {
    Regex(fancy_regex::Regex),
    Literal { needle: String, ignore_case: bool },
}

impl Matcher {
    fn matches(&self, text: &str) -> bool {
        match self {
            Matcher::Regex(regex) => regex.is_match(text).unwrap_or(false),
            Matcher::Literal {
                needle,
                ignore_case,
            } => {
                if *ignore_case {
                    text.to_lowercase().contains(needle)
                } else {
                    text.contains(needle)
                }
            }
        }
    }
}

struct SearchState<'a> {
    root: &'a Path,
    matcher: &'a Matcher,
    glob: Option<Regex>,
    glob_has_slash: bool,
    limit: usize,
    only_names: bool,
    deadline: Instant,
    timed_out: bool,
    truncated: bool,
    skipped_large: usize,
    matches: Vec<Value>,
}

impl SearchState<'_> {
    fn done(&mut self) -> bool {
        if self.timed_out || self.truncated {
            return true;
        }
        if Instant::now() >= self.deadline {
            self.timed_out = true;
            return true;
        }
        false
    }

    fn push_match(&mut self, value: Value) {
        if self.matches.len() >= self.limit {
            self.truncated = true;
            return;
        }
        self.matches.push(value);
    }

    fn handle_file(&mut self, path: &Path, rel: &str, name: &str) {
        if let Some(glob) = &self.glob {
            let candidate = if self.glob_has_slash {
                rel.replace('\\', "/")
            } else {
                name.to_owned()
            };
            if !glob.is_match(&candidate) {
                return;
            }
        }
        if self.only_names {
            if self.matcher.matches(rel) {
                self.push_match(json!({"path": rel}));
            }
            return;
        }
        let Ok(metadata) = fs::metadata(path) else {
            return;
        };
        if metadata.len() > MAX_BYTES_PER_FILE {
            self.skipped_large += 1;
            return;
        }
        let Ok(bytes) = fs::read(path) else {
            return;
        };
        if is_binary(&bytes) {
            return;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (index, raw_line) in text.split('\n').enumerate() {
            if index % 256 == 0 && self.done() {
                return;
            }
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if !self.matcher.matches(line) {
                continue;
            }
            if self.matches.len() >= self.limit {
                self.truncated = true;
                return;
            }
            let trimmed = line.trim_end_matches([' ', '\t', '\r']);
            self.matches.push(json!({
                "path": rel,
                "line": index + 1,
                "text": truncate(trimmed, MAX_LINE_TEXT),
            }));
        }
    }
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|byte| *byte == 0)
}

fn walk(state: &mut SearchState<'_>, dir: &Path) {
    if state.done() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        if state.done() {
            return;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if file_type.is_dir() {
            if PRUNED_DIRS.contains(&name.as_ref()) {
                continue;
            }
            walk(state, &entry.path());
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        let rel = path
            .strip_prefix(state.root)
            .map(Path::to_path_buf)
            .unwrap_or_else(|_| path.clone());
        let rel = rel.to_string_lossy().into_owned();
        state.handle_file(&path, &rel, &name);
    }
}

pub(crate) struct SearchFilesTool {
    pub(crate) shared: Shared,
}

impl Tool for SearchFilesTool {
    fn name(&self) -> &str {
        "search_files"
    }

    fn description(&self) -> String {
        "Finds files by name or content.".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {"type": "string", "minLength": 1, "maxLength": 500, "description": "Search string or regex"},
                "path": {"type": "string", "default": ".", "description": "Directory relative to DATA_DIR or absolute"},
                "glob": {"type": "string", "maxLength": 200, "description": "Glob filter. A slash makes it root-relative ('src/**/*.js'); without one it matches the file name at any depth ('*.ts')"},
                "regex": {"type": "boolean", "default": false},
                "ignoreCase": {"type": "boolean", "default": false, "description": "Case-insensitive matching (default: case-sensitive)"},
                "mode": {"type": "string", "enum": ["content", "files"], "default": "content"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "default": 50},
                "timeoutMs": {"type": "integer", "exclusiveMinimum": 0, "maximum": 300000, "description": "Cut the search after this many milliseconds (default 60000)"}
            },
            "required": ["query"]
        })
    }

    fn approval_args(&self, args: &Value, _data_dir: Option<&Path>) -> Value {
        json!({
            "path": args.get("path").cloned().unwrap_or(Value::Null),
            "query": args.get("query").cloned().unwrap_or(Value::Null)
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let raw_query = string_field(&args, "query")?;
            let query = raw_query.trim();
            if query.is_empty() {
                return Err(ToolError::Failed(
                    "search_files requires non-empty query".to_owned(),
                ));
            }
            if query.chars().count() > 500 {
                return Err(ToolError::Failed(
                    "query must be at most 500 characters".to_owned(),
                ));
            }
            let input_path = match args.get("path") {
                None | Some(Value::Null) => ".",
                Some(Value::String(path)) => path.as_str(),
                Some(_) => return Err(ToolError::Failed("path must be a string".to_owned())),
            };
            let glob = match args.get("glob") {
                None | Some(Value::Null) => None,
                Some(Value::String(glob)) if glob.is_empty() => None,
                Some(Value::String(glob)) => {
                    if glob.chars().count() > 200 {
                        return Err(ToolError::Failed(
                            "glob must be at most 200 characters".to_owned(),
                        ));
                    }
                    Some(glob.clone())
                }
                Some(_) => return Err(ToolError::Failed("glob must be a string".to_owned())),
            };
            let regex = optional_bool(&args, "regex", false)?;
            let ignore_case = optional_bool(&args, "ignoreCase", false)?;
            let mode = match args.get("mode") {
                None | Some(Value::Null) => "content",
                Some(Value::String(mode)) if mode == "content" || mode == "files" => mode.as_str(),
                Some(_) => {
                    return Err(ToolError::Failed(
                        "mode must be \"content\" or \"files\"".to_owned(),
                    ));
                }
            };
            let limit = match optional_positive_int(&args, "limit")? {
                Some(limit) if limit <= 1000 => limit,
                Some(_) => return Err(ToolError::Failed("limit must be at most 1000".to_owned())),
                None => 50,
            };
            let timeout_ms = match optional_positive_int(&args, "timeoutMs")? {
                Some(timeout) if timeout <= 300_000 => timeout as u64,
                Some(_) => {
                    return Err(ToolError::Failed(
                        "timeoutMs must be at most 300000".to_owned(),
                    ));
                }
                None => DEFAULT_SEARCH_TIMEOUT_MS,
            };

            let matcher = if regex {
                let compiled = fancy_regex::RegexBuilder::new(query)
                    .case_insensitive(ignore_case)
                    .build()
                    .map_err(|error| ToolError::Failed(format!("invalid regex: {error}")))?;
                Matcher::Regex(compiled)
            } else if ignore_case {
                Matcher::Literal {
                    needle: query.to_lowercase(),
                    ignore_case: true,
                }
            } else {
                Matcher::Literal {
                    needle: query.to_owned(),
                    ignore_case: false,
                }
            };

            let glob_has_slash = glob.as_deref().is_some_and(|glob| glob.contains('/'));
            let glob_regex = match glob.as_deref() {
                Some(glob) => Some(
                    glob_to_regex(glob)
                        .map_err(|error| ToolError::Failed(format!("invalid glob: {error}")))?,
                ),
                None => None,
            };

            let root: PathBuf = self.shared.resolve_readable(input_path)?;
            let metadata = fs::metadata(&root).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    ToolError::Failed(format!(
                        "search path does not exist: {}",
                        display_path(&root)
                    ))
                } else {
                    ToolError::Failed(error.to_string())
                }
            })?;
            if !metadata.is_dir() {
                return Err(ToolError::Failed(format!(
                    "search path is not a directory: {}",
                    display_path(&root)
                )));
            }

            let mut state = SearchState {
                root: &root,
                matcher: &matcher,
                glob: glob_regex,
                glob_has_slash,
                limit,
                only_names: mode == "files",
                deadline: Instant::now() + Duration::from_millis(timeout_ms),
                timed_out: false,
                truncated: false,
                skipped_large: 0,
                matches: Vec::new(),
            };
            walk(&mut state, &root);

            let mut output = json!({
                "query": query,
                "path": input_path,
                "mode": mode,
                "total": state.matches.len(),
                "truncated": state.truncated,
                "skippedLarge": state.skipped_large,
                "matches": state.matches,
            });
            if state.timed_out {
                output["timed_out"] = json!(true);
                output["note"] =
                    json!("the search hit its time limit: the matches are what it reached");
            }
            ok_json(output)
        })
    }
}
