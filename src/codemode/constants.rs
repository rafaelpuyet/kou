// Fixed codemode limits and the core tools the sandbox may call inside `run`.
pub const CODEMODE_TOOL_NAME: &str = "codemode";

pub const CODEMODE_CORE_TOOL_NAMES: &[&str] = &[
    "read",
    "write",
    "edit",
    "bash",
    "browser",
    "search_files",
    "search_history",
    "memory",
    "manual",
    "todo",
    "sessions",
    "record",
    "transcribe",
    "process_manage",
    "skill",
    "classify",
];

pub const CODEMODE_TIMEOUT_MS: u64 = 60_000;
pub const CODEMODE_MEMORY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
pub const CODEMODE_STACK_LIMIT_BYTES: usize = 1024 * 1024;
/// Largest JSON envelope one host tool call may return into the sandbox.
pub const CODEMODE_MAX_RESULT_BYTES: usize = 1024 * 1024;
/// Model-facing final result budget; larger output spills to a scratch file.
pub const CODEMODE_MAX_OUTPUT_CHARS: usize = 128 * 1024;
pub const CODEMODE_MAX_LOGS_CHARS: usize = 32 * 1024;
pub const CODEMODE_MAX_CODE_CHARS: usize = 200_000;
pub const CODEMODE_MAX_CONCURRENCY: usize = 8;
