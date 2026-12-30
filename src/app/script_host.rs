//! Codemode for one scope: which tools a script may call and how each call reaches them.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::RwLock;

use crate::codemode::{
    CatalogSource, CodemodeExternalTool, CodemodeOptions, CodemodeTool, HostBridge, build_catalog,
    clip_description,
};
use crate::mcp::McpManager;
use crate::tools::context::{Asked, authorize_asking, settle_text, without_untrusted_marking};
use crate::tools::schema_check::{format_issues, normalize_input};
use crate::tools::{GateContext, Policy, Tool, ToolAbout, ToolRegistry};

use super::tools::RegistrySlot;

pub(crate) struct ScriptTools {
    pub(crate) slot: RegistrySlot,
    pub(crate) policy: Policy,
    pub(crate) data_dir: PathBuf,
    pub(crate) core_names: &'static [&'static str],
    /// Core tools of scripts that the model does not see as its own.
    pub(crate) extra_core: BTreeMap<String, Arc<dyn Tool>>,
    pub(crate) catalog: CatalogSource,
}

/// The external tools connected right now, only those marked read-only when asked.
pub(crate) fn external_catalog(
    mcp: Option<Arc<RwLock<McpManager>>>,
    only_read_only: bool,
) -> CatalogSource {
    let Some(manager) = mcp else {
        return Arc::new(Vec::new);
    };
    Arc::new(move || {
        let descriptors = manager
            .try_read()
            .map(|guard| guard.catalog())
            .unwrap_or_default();
        let tools: Vec<CodemodeExternalTool> = descriptors
            .into_iter()
            .filter(|tool| tool.read_only || !only_read_only)
            .map(|tool| CodemodeExternalTool {
                server: tool.server,
                name: tool.name,
                description: tool.description,
                input_schema: Some(tool.input_schema),
                output_schema: tool.output_schema,
                read_only: tool.read_only,
            })
            .collect();
        build_catalog(&tools)
    })
}

fn registry_of(slot: &RegistrySlot) -> Option<Arc<ToolRegistry>> {
    slot.read().ok().and_then(|guard| guard.clone())
}

fn single_input(args: &[Value], too_many: String, not_object: String) -> Result<Value, String> {
    match args {
        [] => Ok(json!({})),
        [input] if input.is_object() => Ok(input.clone()),
        [_] => Err(not_object),
        _ => Err(too_many),
    }
}

fn raw_value(content: String) -> Value {
    serde_json::from_str(&content).unwrap_or(Value::String(content))
}

impl ScriptTools {
    pub(crate) fn into_tool(self) -> CodemodeTool {
        let slot = self.slot.clone();
        let core_names = self.core_names;
        let extra: Vec<String> = self.extra_core.keys().cloned().collect();
        let spill_dir = self.data_dir.join("scratch").join("codemode");
        CodemodeTool::new(CodemodeOptions {
            catalog: self.catalog.clone(),
            core_tools: Arc::new(move || {
                let mut names = registry_of(&slot)
                    .map(|registry| registry.names())
                    .unwrap_or_default();
                names.extend(extra.iter().cloned());
                names.retain(|name| core_names.contains(&name.as_str()));
                names
            }),
            host: Arc::new(self),
            timeout: None,
            spill_dir: Some(spill_dir),
        })
    }

    async fn core(
        &self,
        registry: &ToolRegistry,
        name: &str,
        args: &[Value],
    ) -> Result<Value, String> {
        let extra = self.extra_core.get(name);
        let target = extra.cloned().or_else(|| registry.get(name));
        let Some(target) = target.filter(|_| self.core_names.contains(&name)) else {
            return Err(format!(
                "Tool \"{name}\" is not available inside codemode in this scope."
            ));
        };
        let input = single_input(
            args,
            format!("Call tools.{name} with one object argument, e.g. tools.{name}({{ ... }})."),
            format!("Arguments for tools.{name} must be a JSON object."),
        )?;
        let input = normalize_input(&target.parameters(), &input).map_err(|issues| {
            format!(
                "Invalid arguments for tools.{name}: {}",
                format_issues(&issues)
            )
        })?;
        if name == "browser" && input.get("action").and_then(Value::as_str) == Some("handoff") {
            return Err("browser handoff is not available inside codemode".to_owned());
        }
        let output = match extra {
            Some(tool) => tool.run(input).await,
            None => registry.run(&self.policy, None, name, input).await,
        }
        .map_err(|error| error.to_string())?;
        Ok(raw_value(output.content))
    }

    async fn external(
        &self,
        registry: &ToolRegistry,
        server: &str,
        tool: &str,
        args: &[Value],
    ) -> Result<Value, String> {
        let key = format!("{server}.{tool}");
        let entry = (self.catalog)().into_iter().find(|entry| entry.name == key);
        let (Some(entry), Some(dispatcher)) = (entry, registry.get("mcp")) else {
            return Err(format!(
                "Unknown external tool \"{key}\". Use codemode list and describe to see available tools."
            ));
        };
        let input = single_input(
            args,
            format!("Call tools.{key} with one object argument."),
            format!("Arguments for tools.{key} must be a JSON object."),
        )?;
        let gate = GateContext::new(self.data_dir.clone(), self.policy.clone());
        let about = ToolAbout {
            name: entry.name.clone(),
            description: entry
                .description
                .as_deref()
                .map(|text| clip_description(text, 400)),
        };
        let asked = Asked {
            shown: Some(&input),
            about: Some(&about),
            ..Asked::default()
        };
        let target = json!({
            "server": entry.original_server,
            "tool": entry.original_tool,
            "toolKey": entry.name,
            "readOnly": entry.read_only,
        });
        authorize_asking("mcp", &gate, &target, asked)
            .await
            .map_err(|blocked| blocked.to_string())?;
        let output = dispatcher
            .run(json!({
                "server": entry.original_server,
                "tool": entry.original_tool,
                "arguments": input,
            }))
            .await
            .map_err(|error| error.to_string())?;
        Ok(raw_value(settle_text(
            "mcp",
            &self.data_dir,
            output.content,
        )))
    }

    async fn dispatch(&self, request: &str) -> Result<Value, String> {
        let request: Value = serde_json::from_str(request)
            .map_err(|_| "codemode host call was not valid JSON".to_owned())?;
        let text = |key: &str| request.get(key).and_then(Value::as_str).unwrap_or("");
        let args = request
            .get("args")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let registry = registry_of(&self.slot)
            .ok_or_else(|| "codemode host bridge is not ready".to_owned())?;
        match text("kind") {
            "core" => self.core(&registry, text("name"), args).await,
            "mcp" => {
                self.external(&registry, text("server"), text("tool"), args)
                    .await
            }
            _ => Err("Unknown codemode host call".to_owned()),
        }
    }
}

impl HostBridge for ScriptTools {
    fn call<'a>(&'a self, request: &'a str) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(without_untrusted_marking(self.dispatch(request)))
    }
}
