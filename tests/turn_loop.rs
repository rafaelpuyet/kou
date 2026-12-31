// The turn loop: a tool call goes through the gate, its result comes back to the model, and the
// turn closes with the final text; the cap ends it with one call that cannot act.
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou::llm::loop_runner::{TurnContext, TurnEvent, resolve_max_iterations, run_turn};
use kou::llm::messages::ChatMessage;
use kou::llm::providers::resolve;
use kou::llm::stream::{Transport, TransportResponse};
use kou::tools::{
    ActionRule, Policy, PolicyOptions, Tool, ToolError, ToolOutput, ToolRegistry, ToolRule,
};
use serde_json::{Value, json};

struct Scripted {
    answers: Mutex<VecDeque<String>>,
    requests: Mutex<Vec<Value>>,
}

impl Scripted {
    fn new(answers: &[&str]) -> Self {
        Scripted {
            answers: Mutex::new(answers.iter().map(|answer| (*answer).to_owned()).collect()),
            requests: Mutex::new(Vec::new()),
        }
    }
}

impl Transport for Scripted {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        self.requests
            .lock()
            .unwrap()
            .push(serde_json::from_slice(&body).unwrap());
        let answer = self
            .answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| sse_text("done"));
        Ok(TransportResponse {
            status: 200,
            body: answer,
        })
    }
}

fn sse_text(text: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"content\":{}}}}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(text).unwrap()
    )
}

fn sse_tool_call(id: &str, name: &str, arguments: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":{},\"function\":{{\"name\":{},\"arguments\":{}}}}}]}},\"finish_reason\":\"tool_calls\"}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(id).unwrap(),
        serde_json::to_string(name).unwrap(),
        serde_json::to_string(arguments).unwrap(),
    )
}

struct Echo;

impl Tool for Echo {
    fn name(&self) -> &str {
        "echo"
    }

    fn description(&self) -> String {
        "Echoes its text".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({"type": "object", "properties": {"text": {"type": "string"}}})
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            Ok(ToolOutput::text(text))
        })
    }
}

fn provider() -> kou::llm::providers::ResolvedProvider {
    resolve(
        "openai/gpt-5",
        &kou::llm::catalog::builtin_catalog(),
        |name| (name == "OPENAI_API_KEY").then(|| "sk-test".to_owned()),
        None,
    )
    .unwrap()
}

fn registry() -> ToolRegistry {
    let mut registry = ToolRegistry::new();
    registry.register(Arc::new(Echo)).unwrap();
    registry
}

#[test]
fn a_tool_call_round_trips_through_the_gate_and_the_turn_closes_with_the_answer() {
    let transport = Scripted::new(&[
        &sse_tool_call("call_1", "echo", r#"{"text":"hello"}"#),
        &sse_text("All done: hello"),
    ]);
    let provider = provider();
    let registry = registry();
    let policy = Policy::new(PolicyOptions::default());
    let context = TurnContext {
        transport: &transport,
        provider: &provider,
        registry: Some(&registry),
        policy: &policy,
        approver: None,
        max_iterations: 10,
        context_window: None,
        journal: None,
    };
    let mut events = Vec::new();
    let outcome = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(run_turn(
            context,
            Some("You are Kou"),
            vec![ChatMessage::user("hi")],
            &mut |event| events.push(event.clone()),
        ))
        .unwrap();

    assert_eq!(outcome.final_text, "All done: hello");
    assert_eq!(outcome.rounds, 2);
    assert_eq!(outcome.messages[1].role(), "user");
    assert!(events.iter().any(
        |event| matches!(event, TurnEvent::ToolFinished { name, ok: true } if name == "echo")
    ));

    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["tools"][0]["function"]["name"], "echo");
    assert_eq!(
        requests[1]["messages"].as_array().unwrap().len(),
        4,
        "system, user, assistant call, tool result"
    );
    assert_eq!(
        requests[1]["messages"][3]["content"], "hello",
        "the tool output reaches the model"
    );
}

#[test]
fn a_denied_tool_reaches_the_model_as_an_error_and_the_turn_goes_on() {
    let transport = Scripted::new(&[
        &sse_tool_call("call_1", "echo", r#"{"text":"hello"}"#),
        &sse_text("I could not do it"),
    ]);
    let provider = provider();
    let registry = registry();
    let policy = Policy::new(PolicyOptions {
        tool_rules: BTreeMap::from([("echo".to_owned(), ToolRule::Whole(ActionRule::Deny))]),
        ..PolicyOptions::default()
    });
    let context = TurnContext {
        transport: &transport,
        provider: &provider,
        registry: Some(&registry),
        policy: &policy,
        approver: None,
        max_iterations: 10,
        context_window: None,
        journal: None,
    };
    let mut events = Vec::new();
    let outcome = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(run_turn(
            context,
            None,
            vec![ChatMessage::user("hi")],
            &mut |event| events.push(event.clone()),
        ))
        .unwrap();

    assert_eq!(outcome.final_text, "I could not do it");
    assert!(
        events
            .iter()
            .any(|event| matches!(event, TurnEvent::ToolFinished { ok: false, .. }))
    );
    let requests = transport.requests.lock().unwrap();
    let tool_message = requests[1]["messages"][2]["content"].as_str().unwrap();
    assert!(tool_message.contains("Blocked by policy"), "{tool_message}");
}

#[test]
fn the_cap_ends_the_turn_after_its_last_step() {
    let transport = Scripted::new(&[
        &sse_tool_call("call_1", "echo", r#"{"text":"again"}"#),
        &sse_text("never asked"),
    ]);
    let provider = provider();
    let registry = registry();
    let policy = Policy::new(PolicyOptions::default());
    let context = TurnContext {
        transport: &transport,
        provider: &provider,
        registry: Some(&registry),
        policy: &policy,
        approver: None,
        max_iterations: 1,
        context_window: None,
        journal: None,
    };
    let outcome = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(run_turn(
            context,
            None,
            vec![ChatMessage::user("hi")],
            &mut |_| {},
        ))
        .unwrap();

    assert!(outcome.stopped_by_cap);
    assert!(outcome.messages.last().unwrap().is_tool());
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[test]
fn the_iteration_cap_honours_the_no_cap_words_and_ignores_junk() {
    assert_eq!(resolve_max_iterations(|_| None), 500);
    assert_eq!(resolve_max_iterations(|_| Some("7".to_owned())), 7);
    assert_eq!(
        resolve_max_iterations(|_| Some("unlimited".to_owned())),
        usize::MAX
    );
    assert_eq!(
        resolve_max_iterations(|_| Some("-1".to_owned())),
        usize::MAX
    );
    assert_eq!(resolve_max_iterations(|_| Some("banana".to_owned())), 500);
}

#[test]
fn an_handler_event_keeps_streaming_text_and_phase_order() {
    let transport = Scripted::new(&[&sse_text("hola")]);
    let provider = provider();
    let registry = registry();
    let policy = Policy::new(PolicyOptions::default());
    let context = TurnContext {
        transport: &transport,
        provider: &provider,
        registry: Some(&registry),
        policy: &policy,
        approver: None,
        max_iterations: 3,
        context_window: None,
        journal: None,
    };
    let mut events: Vec<TurnEvent> = Vec::new();
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(run_turn(
            context,
            None,
            vec![ChatMessage::user("hi")],
            &mut |event| events.push(event.clone()),
        ))
        .unwrap();
    assert!(matches!(
        events[0],
        TurnEvent::Phase(kou::llm::TurnPhase::Thinking)
    ));
    assert!(
        events
            .iter()
            .any(|event| matches!(event, TurnEvent::Text(text) if text == "hola"))
    );
}
