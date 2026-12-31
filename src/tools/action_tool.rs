//! One tool in front of several verbs: chooses one from `action` and passes transformed args.
use std::collections::BTreeMap;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::Value;

use super::registry::{Tool, ToolError, ToolOutput};

type ArgsTransform = Arc<dyn Fn(&Value) -> Value + Send + Sync>;

pub struct ActionTool {
    name: String,
    description: String,
    parameters: Value,
    actions: BTreeMap<String, Arc<dyn Tool>>,
    transform: Option<ArgsTransform>,
}

impl ActionTool {
    pub fn new(
        name: impl Into<String>,
        description: impl Into<String>,
        parameters: Value,
        actions: BTreeMap<String, Arc<dyn Tool>>,
    ) -> Self {
        ActionTool {
            name: name.into(),
            description: description.into(),
            parameters,
            actions,
            transform: None,
        }
    }

    pub fn with_args(
        mut self,
        transform: impl Fn(&Value) -> Value + Send + Sync + 'static,
    ) -> Self {
        self.transform = Some(Arc::new(transform));
        self
    }
}

impl Tool for ActionTool {
    fn name(&self) -> &str {
        &self.name
    }

    fn description(&self) -> String {
        self.description.clone()
    }

    fn parameters(&self) -> Value {
        self.parameters.clone()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let Some(target) = self.actions.get(&action) else {
                return Err(ToolError::Failed(format!("unknown action: {action}")));
            };
            let mapped = match &self.transform {
                Some(transform) => transform(&args),
                None => args,
            };
            target.run(mapped).await
        })
    }
}
