//! Codemode: sandboxed JavaScript that orchestrates tools through a JSON host bridge.
mod bootstrap;
pub mod catalog;
pub mod constants;
mod logs;
pub mod protocol;
pub mod runtime;
pub mod tool;

pub use catalog::{
    CodemodeCatalogEntry, CodemodeExternalTool, CodemodeInput, build_catalog, clip_description,
    describe_catalog, list_catalog, normalize_mcp_identifier,
};
pub use constants::{
    CODEMODE_CORE_TOOL_NAMES, CODEMODE_MAX_CONCURRENCY, CODEMODE_MAX_LOGS_CHARS,
    CODEMODE_MAX_OUTPUT_CHARS, CODEMODE_MAX_RESULT_BYTES, CODEMODE_MEMORY_LIMIT_BYTES,
    CODEMODE_STACK_LIMIT_BYTES, CODEMODE_TIMEOUT_MS, CODEMODE_TOOL_NAME,
};
pub use protocol::{CodemodeManifest, HostEnvelope};
pub use runtime::{RunLimits, ScriptHost, ScriptOutcome, run_script};
pub use tool::{CatalogSource, CodemodeOptions, CodemodeTool, CoreToolsSource, HostBridge};
