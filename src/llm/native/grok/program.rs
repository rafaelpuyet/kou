use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::client::{NativeClientId, NativeFailure};
use super::super::grok_home::grok_home;
use super::super::process::{ProgramOptions, start_program};
use super::super::rpc::{ProgramRpc, RpcMessage, RpcOptions};
use super::model::{SIGNED_IN, failure, failure_for};
use crate::llm::stream::StreamError;
pub(super) struct GrokProgram {
    pub rpc: Arc<ProgramRpc>,
    pub home: crate::llm::native::grok_home::GrokHome,
}

impl GrokProgram {
    pub fn new(
        program: &Path,
        on_message: Arc<dyn Fn(RpcMessage) + Send + Sync>,
        on_end: Arc<dyn Fn(StreamError) + Send + Sync>,
    ) -> Arc<Self> {
        let home = grok_home();
        let args: Vec<String> = ["agent", "--no-leader", "stdio"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        let spawned = start_program(
            program,
            &args,
            &ProgramOptions {
                env: home.env.clone(),
                cwd: home.work.clone(),
            },
        );
        let rpc = ProgramRpc::new(
            spawned,
            RpcOptions {
                client: NativeClientId::Grok,
                label: "Grok".to_owned(),
                envelope: Some(json!({ "jsonrpc": "2.0" })),
                codes: BTreeMap::from([
                    (-32000, NativeFailure::SignedOut),
                    (-32003, NativeFailure::Limit),
                ]),
                failure_of: Some(Arc::new(|error| {
                    let status = error
                        .data
                        .get("http_status")
                        .and_then(Value::as_f64)
                        .filter(|value| *value >= 0.0)
                        .map(|value| value as u16)?;
                    Some(failure_for(status))
                })),
                on_message,
                on_end,
            },
        );
        Arc::new(GrokProgram { rpc, home })
    }

    /// Without a sign-in of a plan nothing is started, so a key never pays instead.
    pub async fn sign_in(&self) -> Result<(), StreamError> {
        let result = self
            .rpc
            .call(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": { "name": "kou", "title": "Kou", "version": "1" }
                }),
            )
            .await?;
        let has_plan = result
            .get("authMethods")
            .and_then(Value::as_array)
            .is_some_and(|methods| {
                methods
                    .iter()
                    .any(|method| method.get("id").and_then(Value::as_str) == Some(SIGNED_IN))
            });
        if !has_plan {
            return Err(failure(NativeFailure::SignedOut, "Grok is not signed in."));
        }
        self.rpc
            .call("authenticate", json!({ "methodId": SIGNED_IN }))
            .await?;
        Ok(())
    }
}
