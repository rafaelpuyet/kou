//! Domain tools: memory, todo, vault and the owner's manual.
use std::path::Path;
use std::sync::Arc;

use super::registry::Tool;

pub fn create_domain_tools(data_dir: &Path, memory_dir: &Path) -> Vec<Arc<dyn Tool>> {
    super::base_compose::compose_domain_tools(data_dir, memory_dir)
}

pub fn compose_domain_tools(data_dir: &Path, memory_dir: &Path) -> Vec<Arc<dyn Tool>> {
    super::base_compose::compose_domain_tools(data_dir, memory_dir)
}
