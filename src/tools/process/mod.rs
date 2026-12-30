//! Background process registry and the `process_manage` tool.

pub mod registry;
pub mod system;
pub mod tool;
pub mod types;

pub use registry::{
    LogResult, PollResult, ProcessInfo, ProcessRegistry, ProcessTarget, SpawnOptions, WaitResult,
};
pub use tool::{PROCESS_DESCRIPTION, ProcessManageTool};
