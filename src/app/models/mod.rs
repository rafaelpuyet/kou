//! Model catalog metadata, persisted capabilities, profile resolution and profile health.
pub mod accounts;
pub mod capabilities;
pub mod clients;
pub mod custom;
pub mod health;
mod health_routine;
mod official_refresh;
mod provider;
mod refresh;
mod resolve;
pub mod subsystem;

pub use accounts::{link_companion, restore_accounts, restore_accounts_with};
pub use capabilities::{
    CapabilitySource, ModelCapabilities, forget_provider_capabilities, load_context_windows,
    load_model_capabilities, save_context_window, save_model_capabilities,
};
pub use custom::{add_custom_model, custom_models, forget_custom_models, remove_custom_model};
pub use health::{ProfileHealth, is_provider_failure};
pub use subsystem::{
    ModelsSubsystem, ResolvedRunModel, UNKNOWN_MODEL_CAPABILITIES, model_capabilities,
};
