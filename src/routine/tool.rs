//! The model-facing `routine` tool: schedule, inspect, run, log and repair routines.
pub(super) use crate::util::uuid::random_uuid;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::model::{RoutineJob, RoutineView, ViewFormat, view_format_from_code};
use super::store::load_routine_jobs;
use super::tool_actions::execute_action;
use super::tool_schema::{
    RoutineJobToolDeps, RoutineWidgetInput, input_schema, is_mutating_action, parse_tool_input,
};
use crate::tools::registry::{Tool, ToolError, ToolOutput};

pub const OWN_CARD: &str = "<!--own-card-->";

pub struct RoutineTool {
    pub(super) deps: RoutineJobToolDeps,
    lock: tokio::sync::Mutex<()>,
}

impl RoutineTool {
    pub fn new(deps: RoutineJobToolDeps) -> Self {
        RoutineTool {
            deps,
            lock: tokio::sync::Mutex::new(()),
        }
    }

    fn description(&self) -> String {
        let profiles = self.deps.current_profile_names();
        let profile_note = if profiles.is_empty() {
            String::new()
        } else {
            format!(
                " Model profiles available for the profile field: {}.",
                profiles.join(", ")
            )
        };
        format!(
            "Schedules routines and keeps state between runs. Present the title to the person and use name as the stable ID for actions. Use message for a one-shot with prepared text, widget for a one-shot that delivers a widget drawn now instead of text, prompt for work that needs judgment, or script for a deterministic check. Bind a routine's deliveries and journal entries to a chat session with sessionId, using the id from sessions; it is required on create. noAgent delivers script stdout directly. Add notifications to a model-driven routine for event intake without a clock schedule. Choose notifications.target when creating or editing it. Each ready case goes directly to one target. Use isolated (default) for an independent routine run or session to continue the bound conversation with its existing decisions. The session route skips the isolated model and uses the chat's active model and context. The collector runs as Node by default, or as a codemode function body with runtime codemode that can call core tools including browser (except handoff) and external tools, receiving the previous cursor as cursor and returning the batch. Only nextRunAt is scheduled by the current clock. Later times are estimates. Execution, a positive finding and delivery are separate facts. Use get_state by name for saved progress and the last five results newest first, where skipped, error and failed are distinct outcomes. Use log with summary for verified work; for your own run, status success or failed is required, and the last own log supplies the run's status and activity report to Journal. On a Dreaming run's own log, journal: true submits the summary as an activity report for Journal. A verified path repair uses repair_path with the listed updatedAt and evidence; undo_repair reverses it in chat. System routines are always active and cannot be paused, resumed, edited or deleted.{profile_note}"
        )
    }
}

fn widget_view(input: &RoutineWidgetInput, code: String, format_source: &str) -> RoutineView {
    let format = match input.format.as_deref() {
        Some("svg") => ViewFormat::Svg,
        Some("html") => ViewFormat::Html,
        _ if view_format_from_code(format_source) == "svg" => ViewFormat::Svg,
        _ => ViewFormat::Html,
    };
    RoutineView {
        title: input.title.clone(),
        code,
        format,
    }
}

async fn prepared_widget(
    widget: Option<&RoutineWidgetInput>,
    deps: &RoutineJobToolDeps,
) -> Result<Option<RoutineView>, String> {
    let Some(widget) = widget else {
        return Ok(None);
    };
    let (code, format_source) = if let Some(code) = &widget.code {
        (Some(code.clone()), code.clone())
    } else if let Some(brief) = &widget.brief {
        let Some(draw) = &deps.draw_widget else {
            return Err("The widget could not be drawn. Pass its code or use message.".into());
        };
        match draw(widget.title.clone(), brief.clone()).await {
            Some(drawn) => (Some(format!("{OWN_CARD}{drawn}")), drawn),
            None => (None, String::new()),
        }
    } else {
        (None, String::new())
    };
    let Some(code) = code else {
        return Err("The widget could not be drawn. Pass its code or use message.".into());
    };
    Ok(Some(widget_view(widget, code, &format_source)))
}

impl Tool for RoutineTool {
    fn name(&self) -> &str {
        "routine"
    }

    fn description(&self) -> String {
        self.description()
    }

    fn parameters(&self) -> Value {
        input_schema()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let mut input = match parse_tool_input(args) {
                Ok(input) => input,
                Err(error) => {
                    return Ok(ToolOutput::text(
                        json!({ "ok": false, "error": error }).to_string(),
                    ));
                }
            };
            let widget = if matches!(input.action.as_str(), "create" | "edit") {
                match prepared_widget(input.widget.as_ref(), &self.deps).await {
                    Ok(widget) => widget,
                    Err(error) => {
                        return Ok(ToolOutput::text(
                            json!({ "ok": false, "error": error }).to_string(),
                        ));
                    }
                }
            } else {
                None
            };
            input.widget = None;
            let result = if is_mutating_action(&input.action) {
                let _guard = self.lock.lock().await;
                execute_action(&self.deps, &input, widget).await
            } else {
                execute_action(&self.deps, &input, widget).await
            };
            Ok(ToolOutput::text(result.to_string()))
        })
    }
}

pub fn routine_tool(deps: RoutineJobToolDeps) -> Arc<dyn Tool> {
    Arc::new(RoutineTool::new(deps))
}

pub fn load_records(deps: &RoutineJobToolDeps) -> Result<Vec<RoutineJob>, String> {
    load_routine_jobs(&deps.data_dir).map_err(|error| error.to_string())
}
