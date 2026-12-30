//! The `skill` tool: lists or activates a skill under `skills/<name>/SKILL.md` on demand.
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};

use crate::skills::{SkillCard, SkillState, list_skills, read_skill, restore_product_skill};

use super::context::{GateContext, gated};
use super::params::opt_string;
use super::registry::{Tool, ToolError, ToolOutput};

pub const SKILL_TOOL: &str = "skill";

pub struct SkillTool {
    dirs: Vec<PathBuf>,
    gate: Option<GateContext>,
    can_reset: bool,
}

impl SkillTool {
    pub fn new<I>(skills_dirs: I) -> Self
    where
        I: IntoIterator<Item = PathBuf>,
    {
        SkillTool {
            dirs: skills_dirs.into_iter().collect(),
            gate: None,
            can_reset: true,
        }
    }

    pub fn from_dir(dir: impl Into<PathBuf>) -> Self {
        SkillTool::new(vec![dir.into()])
    }

    pub fn with_gate(mut self, gate: GateContext) -> Self {
        self.gate = Some(gate);
        self
    }

    pub fn with_can_reset(mut self, can_reset: bool) -> Self {
        self.can_reset = can_reset;
        self
    }

    fn card_json(card: &SkillCard) -> Value {
        json!({
            "skill": card.skill,
            "state": match card.state {
                SkillState::Active => "active",
                SkillState::Archived => "archived",
            },
            "valid": card.valid,
            "version": card.version,
            "description": card.description,
            "reason": card.reason,
        })
    }

    fn execute_inner(&self, action: &str, name: &str) -> Result<Value, ToolError> {
        if action == "list" {
            let skills: Vec<Value> = list_skills(&self.dirs)
                .iter()
                .map(Self::card_json)
                .collect();
            return Ok(json!({"skills": skills}));
        }
        if name.is_empty() {
            return Err(ToolError::Failed(
                "skill tool requires skill or name".to_owned(),
            ));
        }
        if action == "reset" {
            if !self.can_reset {
                return Err(ToolError::Failed(
                    "Reset is outside this skill tool's scope.".to_owned(),
                ));
            }
            let restored = restore_product_skill(&self.dirs, name)
                .map_err(|error| ToolError::Failed(error.to_string()))?;
            return match restored {
                Some(result) => Ok(json!({
                    "name": result.name,
                    "path": result.path.to_string_lossy().into_owned(),
                    "reset": true,
                })),
                None => Err(ToolError::Failed(format!(
                    "no product skill '{name}' to reset"
                ))),
            };
        }
        let skill =
            read_skill(&self.dirs, name).map_err(|error| ToolError::Failed(error.to_string()))?;
        let mut out = Map::new();
        out.insert("name".to_owned(), json!(skill.name));
        out.insert(
            "path".to_owned(),
            json!(skill.path.to_string_lossy().into_owned()),
        );
        out.insert("content".to_owned(), json!(skill.content));
        if let Some(description) = skill.description {
            out.insert("description".to_owned(), json!(description));
        }
        if let Some(version) = skill.version {
            out.insert("version".to_owned(), json!(version));
        }
        if let Some(warnings) = skill.warnings.filter(|items| !items.is_empty()) {
            out.insert("warnings".to_owned(), json!(warnings));
        }
        Ok(Value::Object(out))
    }
}

impl Tool for SkillTool {
    fn name(&self) -> &str {
        SKILL_TOOL
    }

    fn description(&self) -> String {
        let mut text =
            "Lists or activates a skill under skills/<name>/SKILL.md on demand.".to_owned();
        if self.can_reset {
            text.push_str(
                " `reset` puts the shipped original of a product skill back over the local copy.",
            );
        }
        text
    }

    fn parameters(&self) -> Value {
        let actions = if self.can_reset {
            json!(["view", "list", "reset"])
        } else {
            json!(["view", "list"])
        };
        json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": actions},
                "name": {
                    "type": "string",
                    "description": "Skill name to load (matches directory name)"
                },
                "skill": {
                    "type": "string",
                    "description": "Skill name to load (matches directory name)"
                }
            }
        })
    }

    fn gates_itself(&self) -> bool {
        self.gate.is_some()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let action = opt_string(&args, "action")?.unwrap_or_else(|| "view".to_owned());
            let name = opt_string(&args, "name")?
                .or(opt_string(&args, "skill")?)
                .unwrap_or_default()
                .trim()
                .to_owned();
            let allowed = if self.can_reset {
                ["view", "list", "reset"].as_slice()
            } else {
                ["view", "list"].as_slice()
            };
            if !allowed.contains(&action.as_str()) {
                if action == "reset" {
                    return Err(ToolError::Failed(
                        "Reset is outside this skill tool's scope.".to_owned(),
                    ));
                }
                return Err(ToolError::Failed(format!("unknown skill action: {action}")));
            }
            let execute =
                |action: String, name: String| async move { self.execute_inner(&action, &name) };
            let value = match &self.gate {
                Some(gate) => {
                    let gate_args = if name.is_empty() {
                        json!({"action": action})
                    } else {
                        json!({"action": action, "name": name})
                    };
                    let action_for_run = action.clone();
                    let name_for_run = name.clone();
                    let gate = gate.clone();
                    let run = execute(action_for_run, name_for_run);
                    gated(SKILL_TOOL, &gate, &gate_args, || run).await?
                }
                None => execute(action, name).await?,
            };
            Ok(ToolOutput::text(value.to_string()))
        })
    }
}

pub type SharedSkillTool = Arc<SkillTool>;
