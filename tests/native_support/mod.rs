// Official clients as models: enabling a plan, resolving its models, limiting what it spends,
// running turns through Kou's tools, keeping the client open between messages and serving routes.
#![allow(dead_code)]
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use futures_util::future::BoxFuture;
use futures_util::stream::{self, BoxStream, StreamExt};
use kou::config::Config;
use kou::config::model_profiles::normalize_model_profiles;
use kou::llm::loop_runner::{TurnContext, run_turn};
use kou::llm::messages::ChatMessage;
use kou::llm::native::{
    FinishReason, NativeClient, NativeClientId, NativeEvent, NativeFailure, NativeLimits,
    NativeModel, NativeRequest, NativeSession, NativeStatus, NativeToolResult, NativeUsage,
    native_error,
};
use kou::llm::providers::ResolvedProvider;
use kou::llm::stream::{StreamError, Transport, TransportResponse};
use kou::tools::{Policy, PolicyOptions, Tool, ToolError, ToolOutput, ToolRegistry};
use kou_protocol::PlanWindow;
use serde_json::{Value, json};

pub static FLOW_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Clone)]
pub struct FakeState {
    pub installed: bool,
    pub signed_in: bool,
    pub started: usize,
    pub closed: usize,
    pub answered: Vec<Vec<NativeToolResult>>,
    pub resumed: Vec<(usize, usize)>,
    pub resumed_results: Vec<Vec<NativeToolResult>>,
    pub interrupts: usize,
    pub hang: bool,
    pub tool_rounds: usize,
    pub resumable: bool,
    pub usage: bool,
}

pub struct FakeClient {
    pub id: NativeClientId,
    pub label: String,
    pub state: Arc<Mutex<FakeState>>,
}

struct FakeSession {
    pub id: NativeClientId,
    pub state: Arc<Mutex<FakeState>>,
    pub remaining: Arc<Mutex<usize>>,
    pub resumed_flag: Arc<AtomicBool>,
    pub closed: Arc<AtomicBool>,
    pub emitted: Arc<AtomicUsize>,
    pub hang: bool,
}

impl FakeClient {
    pub fn new(id: NativeClientId, label: &str) -> (Arc<Self>, Arc<Mutex<FakeState>>) {
        let state = Arc::new(Mutex::new(FakeState {
            installed: true,
            signed_in: true,
            started: 0,
            closed: 0,
            answered: Vec::new(),
            resumed: Vec::new(),
            resumed_results: Vec::new(),
            interrupts: 0,
            hang: false,
            tool_rounds: 1,
            resumable: false,
            usage: false,
        }));
        (
            Arc::new(FakeClient {
                id,
                label: label.to_owned(),
                state: state.clone(),
            }),
            state,
        )
    }
}

impl NativeClient for FakeClient {
    fn id(&self) -> NativeClientId {
        self.id
    }

    fn label(&self) -> &str {
        &self.label
    }

    fn start(&self, request: NativeRequest) -> Arc<dyn NativeSession> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.started += 1;
        let rounds = if request.tools.is_empty() {
            0
        } else {
            state.tool_rounds
        };
        let hang = state.hang;
        drop(state);
        Arc::new(FakeSession {
            id: self.id,
            state: self.state.clone(),
            remaining: Arc::new(Mutex::new(rounds)),
            resumed_flag: Arc::new(AtomicBool::new(false)),
            closed: Arc::new(AtomicBool::new(false)),
            emitted: Arc::new(AtomicUsize::new(0)),
            hang,
        })
    }

    fn status(&self) -> BoxFuture<'_, NativeStatus> {
        let state = self.state.clone();
        Box::pin(async move {
            let state = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            NativeStatus {
                installed: state.installed,
                signed_in: state.signed_in,
                version: Some("1.0.0".to_owned()),
            }
        })
    }

    fn models(&self) -> BoxFuture<'_, Result<Vec<NativeModel>, StreamError>> {
        Box::pin(async {
            Ok(vec![NativeModel {
                id: "big".to_owned(),
                context: Some(200_000),
                images: Some(true),
                reasoning_levels: vec!["low".to_owned(), "high".to_owned(), "unknown".to_owned()],
            }])
        })
    }

    fn limits(&self) -> BoxFuture<'_, Result<NativeLimits, StreamError>> {
        let state = self.state.clone();
        Box::pin(async move {
            let signed_in = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .signed_in;
            if !signed_in {
                return Err(native_error(
                    NativeClientId::Claude,
                    NativeFailure::SignedOut,
                    "signed out",
                ));
            }
            Ok(NativeLimits {
                plan: Some("pro".to_owned()),
                windows: vec![PlanWindow {
                    minutes: Some(300),
                    name: None,
                    used_percent: serde_json::Number::from(42),
                    resets_at: Some("2026-01-01T05:00:00.000Z".to_owned()),
                }],
            })
        })
    }
}

impl NativeSession for FakeSession {
    fn read(&self) -> BoxStream<'_, Result<NativeEvent, StreamError>> {
        if self.hang && self.emitted.fetch_add(1, Ordering::SeqCst) == 0 {
            return Box::pin(
                stream::once(async { Ok(NativeEvent::Text("I am writ".to_owned())) })
                    .chain(stream::pending()),
            );
        }
        let mut remaining = self
            .remaining
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let events = if *remaining > 0 {
            *remaining -= 1;
            let round = self.emitted.fetch_add(1, Ordering::SeqCst) + 1;
            let usage = if self.id == NativeClientId::Claude
                && round == 1
                && self
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .usage
            {
                Some(NativeUsage {
                    input_total: 100,
                    input_no_cache: 60,
                    cache_read: 40,
                    cache_write: 0,
                    output_total: 20,
                    output_text: Some(15),
                    output_reasoning: Some(5),
                })
            } else {
                None
            };
            vec![
                NativeEvent::ToolCall {
                    id: format!("call_{round}"),
                    name: "look_up".to_owned(),
                    input: "{}".to_owned(),
                },
                NativeEvent::Finish {
                    reason: FinishReason::ToolCalls,
                    usage,
                },
            ]
        } else {
            let suffix = if self.resumed_flag.swap(false, Ordering::SeqCst) {
                "again"
            } else {
                "answer"
            };
            vec![
                NativeEvent::Text(format!("{suffix} from {}", self.id.as_str())),
                NativeEvent::Finish {
                    reason: FinishReason::Stop,
                    usage: None,
                },
            ]
        };
        Box::pin(stream::iter(events.into_iter().map(Ok)))
    }

    fn answer(&self, results: Vec<NativeToolResult>) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .answered
            .push(results);
    }

    fn resume(&self, messages: Vec<ChatMessage>, results: Vec<NativeToolResult>) -> bool {
        if self.closed.load(Ordering::SeqCst) {
            return false;
        }
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.resumed.push((messages.len(), results.len()));
            state.resumed_results.push(results);
        }
        self.resumed_flag.store(true, Ordering::SeqCst);
        true
    }

    fn can_resume(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .resumable
    }

    fn interrupt(&self) -> bool {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.resumable {
            return false;
        }
        state.interrupts += 1;
        true
    }

    fn close(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .closed += 1;
        }
    }
}

pub struct Lookup;

impl Tool for Lookup {
    fn name(&self) -> &str {
        "look_up"
    }

    fn description(&self) -> String {
        "Looks up a value".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({ "type": "object" })
    }

    fn run<'a>(&'a self, _args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async { Ok(ToolOutput::text("found")) })
    }
}

pub struct NeverTransport;

impl Transport for NeverTransport {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        _body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        Err("the official client should not open HTTP".to_owned())
    }
}

pub fn config_with_claude_then_chatgpt(dir: &Path) -> Config {
    Config {
        data_dir: dir.to_string_lossy().into_owned(),
        model_profiles: normalize_model_profiles(Some(&json!({
            "default": {
                "name": "Default",
                "primary": { "provider": "claude", "model": "big" },
                "fallback": { "provider": "chatgpt", "model": "big" }
            }
        }))),
        ..Config::default()
    }
}

pub fn registry() -> ToolRegistry {
    let mut registry = ToolRegistry::new();
    registry.register(Arc::new(Lookup)).unwrap();
    registry
}

pub async fn say(
    provider: &ResolvedProvider,
    registry: &ToolRegistry,
    system: &str,
    messages: Vec<ChatMessage>,
    key: &str,
) -> kou::llm::loop_runner::TurnOutcome {
    let transport = NeverTransport;
    let policy = Policy::new(PolicyOptions::default());
    let context = TurnContext {
        transport: &transport,
        provider,
        registry: Some(registry),
        policy: &policy,
        approver: None,
        max_iterations: 10,
        context_window: None,
        journal: None,
    };
    let mut events = Vec::new();
    kou::llm::relay_session::with_provider_session_key(key, async {
        run_turn(context, Some(system), messages, &mut |event| {
            events.push(event.clone())
        })
        .await
    })
    .await
    .expect("turn")
}

pub fn clear_model_env() {
    unsafe {
        std::env::remove_var("PROVIDER");
        std::env::remove_var("BASE_URL");
        std::env::remove_var("API_KEY");
    }
}
