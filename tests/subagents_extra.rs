// Subagent fork chains, the LLM goal reviewer loop with read-only tools, and the worker tool filter.
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use kou::session::SessionStore;
use kou::storage::open_db;
use kou::subagents::{
    CancelToken, DelegateRuntime, FnRunner, ForkProvider, GoalOnceResult, GoalReviewDeps,
    GoalReviewInput, GoalReviewer, GoalStep, GoalVerdict, LlmGoalReviewer, ResolvedForkModel,
    SubagentForkChainDeps, SubagentForkOptions, SubagentOutcome, TurnRunner, WorkerReply,
    WorkerRequest, build_reviewer_system, create_subagent_fork_fn, filter_delegate_task_tool_map,
    filter_reviewer_tool_map, filter_reviewer_tools, run_goal_review,
};
use kou::tools::{Tool, ToolError, ToolOutput};
use serde_json::{Value, json};

type ForkCalls = Arc<Mutex<Vec<(String, Option<u64>, Option<i64>, Option<usize>)>>>;

struct EchoTool {
    name: &'static str,
}

impl Tool for EchoTool {
    fn name(&self) -> &str {
        self.name
    }

    fn description(&self) -> String {
        format!("fake {}", self.name)
    }

    fn parameters(&self) -> Value {
        json!({"type": "object"})
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move { Ok(ToolOutput::text(args.to_string())) })
    }
}

fn tool(name: &'static str) -> Arc<dyn Tool> {
    Arc::new(EchoTool { name })
}

fn tool_map(names: &[&'static str]) -> BTreeMap<String, Arc<dyn Tool>> {
    names
        .iter()
        .map(|name| ((*name).to_owned(), tool(name)))
        .collect()
}

fn runner<F>(handler: F) -> Arc<dyn TurnRunner>
where
    F: Fn(WorkerRequest, CancelToken) -> BoxFuture<'static, Result<WorkerReply, String>>
        + Send
        + Sync
        + 'static,
{
    Arc::new(FnRunner(handler))
}

#[tokio::test]
async fn fork_chain_retries_primary_and_falls_back_with_resolved_models_and_windows() {
    let calls: ForkCalls = Arc::new(Mutex::new(Vec::new()));
    let calls_run = calls.clone();
    let deps = SubagentForkChainDeps {
        primary: Arc::new(|| "default/model".to_owned()),
        resolve_model: Some(Arc::new(|profile| match profile {
            Some("deep") => Some(ResolvedForkModel {
                model: "provider/primary".to_owned(),
                fallback: "provider/backup".to_owned(),
                context_window_override: Some(111),
                fallback_context_window_override: Some(222),
            }),
            Some("empty") => Some(ResolvedForkModel {
                model: "only/model".to_owned(),
                fallback: String::new(),
                context_window_override: None,
                fallback_context_window_override: None,
            }),
            _ => None,
        })),
        create_provider_for: Arc::new(|model| ForkProvider::new(format!("resolved:{model}"))),
        run_fork: Arc::new(move |_messages, options| {
            let calls_run = calls_run.clone();
            Box::pin(async move {
                calls_run.lock().unwrap().push((
                    options.model.clone(),
                    options.context_window,
                    options.timeout_ms,
                    options.max_steps,
                ));
                if options.model == "resolved:provider/primary" {
                    Err("primary down".to_owned())
                } else {
                    Ok(kou::session::ForkResult {
                        text: "fallback answer".to_owned(),
                        finish_reason: "stop".to_owned(),
                    })
                }
            })
        }),
        env: None,
        backoff_ms: Some(0),
        same_model_retries: Some(2),
    };
    let fork = create_subagent_fork_fn(deps);
    let result = fork(
        Vec::new(),
        SubagentForkOptions {
            profile: Some("deep".to_owned()),
            timeout_ms: Some(0),
            max_steps: Some(4),
            ..SubagentForkOptions::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(result.text, "fallback answer");
    let seen = calls.lock().unwrap().clone();
    assert_eq!(
        seen,
        vec![
            (
                "resolved:provider/primary".to_owned(),
                Some(111),
                Some(0),
                Some(4)
            ),
            (
                "resolved:provider/primary".to_owned(),
                Some(111),
                Some(0),
                Some(4)
            ),
            (
                "resolved:provider/primary".to_owned(),
                Some(111),
                Some(0),
                Some(4)
            ),
            (
                "resolved:provider/backup".to_owned(),
                Some(222),
                Some(0),
                Some(4)
            ),
        ]
    );

    // Without a resolved profile the default primary runs and never falls back.
    calls.lock().unwrap().clear();
    let calls_run_default = calls.clone();
    let primary_only = create_subagent_fork_fn(SubagentForkChainDeps {
        primary: Arc::new(|| "default/model".to_owned()),
        resolve_model: None,
        create_provider_for: Arc::new(|model| ForkProvider::new(format!("resolved:{model}"))),
        run_fork: Arc::new(move |_messages, options| {
            let calls_run = calls_run_default.clone();
            Box::pin(async move {
                calls_run.lock().unwrap().push((
                    options.model.clone(),
                    options.context_window,
                    None,
                    None,
                ));
                Ok(kou::session::ForkResult {
                    text: "primary answer".to_owned(),
                    finish_reason: "stop".to_owned(),
                })
            })
        }),
        env: None,
        backoff_ms: Some(0),
        same_model_retries: Some(2),
    });
    let result = primary_only(Vec::new(), SubagentForkOptions::default())
        .await
        .unwrap();
    assert_eq!(result.text, "primary answer");
    assert_eq!(
        calls.lock().unwrap().as_slice(),
        &[("resolved:default/model".to_owned(), None, None, None)]
    );

    // Exhausting both models reports both failures.
    let exhausted = create_subagent_fork_fn(SubagentForkChainDeps {
        primary: Arc::new(|| "default/model".to_owned()),
        resolve_model: Some(Arc::new(|_| {
            Some(ResolvedForkModel {
                model: "a".to_owned(),
                fallback: "b".to_owned(),
                context_window_override: None,
                fallback_context_window_override: None,
            })
        })),
        create_provider_for: Arc::new(|model| ForkProvider::new(model.to_owned())),
        run_fork: Arc::new(|_messages, options| {
            Box::pin(async move { Err(format!("{} offline", options.model)) })
        }),
        env: None,
        backoff_ms: Some(0),
        same_model_retries: Some(1),
    });
    let error = exhausted(Vec::new(), SubagentForkOptions::default())
        .await
        .unwrap_err();
    assert_eq!(
        error,
        "primary model \"a\" failed: a offline; fallback model \"b\" failed: b offline"
    );
}

#[tokio::test]
async fn goal_review_requires_a_valid_verdict_and_limits_rounds() {
    let requests: Arc<Mutex<Vec<kou::subagents::GoalModelRequest>>> =
        Arc::new(Mutex::new(Vec::new()));
    let requests_call = requests.clone();
    let deps = GoalReviewDeps::new(
        build_reviewer_system(),
        Arc::new(|| {
            let mut map = BTreeMap::new();
            map.insert("read".to_owned(), tool("read"));
            map
        }),
        Arc::new(move |request| {
            let requests_call = requests_call.clone();
            Box::pin(async move {
                let round = {
                    let mut list = requests_call.lock().unwrap();
                    list.push(request.clone());
                    list.len()
                };
                if round == 1 {
                    let verdict_tool = request.tools.get("review_result").unwrap();
                    let rejected = verdict_tool
                        .run(json!({"verdict": "incomplete"}))
                        .await
                        .unwrap();
                    assert!(rejected.content.contains("\"recorded\":false"));
                    assert!(rejected.content.contains("feedback is required"));
                    return Ok(GoalOnceResult {
                        text: "still looking".to_owned(),
                        ..GoalOnceResult::default()
                    });
                }
                let verdict_tool = request.tools.get("review_result").unwrap();
                verdict_tool
                    .run(json!({"verdict": "incomplete", "feedback": " finish the step "}))
                    .await
                    .unwrap();
                Ok(GoalOnceResult::default())
            })
        }),
    );
    let verdict = run_goal_review(
        GoalReviewInput {
            worker_session_id: "session-1".to_owned(),
            goal: "build the report".to_owned(),
            answer: "partial".to_owned(),
            profile: None,
        },
        &deps,
        CancelToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        verdict,
        GoalVerdict::Incomplete {
            feedback: "finish the step".to_owned()
        }
    );
    {
        let seen = requests.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen[0].system.contains("# You are the reviewer"));
        assert!(seen[0].system.contains("`review_result`"));
        assert!(
            seen[0].messages[0]["content"]
                .as_str()
                .unwrap()
                .contains("Goal:\nbuild the report")
        );
        assert!(
            seen[0].messages[0]["content"]
                .as_str()
                .unwrap()
                .contains("partial")
        );
        assert!(seen[0].tools.contains_key("read"));
        assert!(seen[0].tools.contains_key("review_result"));
        assert!(seen[1].messages.iter().any(|message| {
            message["content"]
                .as_str()
                .is_some_and(|text| text.contains("You have not called review_result yet"))
        }));
        assert!(seen[1].messages.iter().any(|message| {
            message["role"] == "assistant" && message["content"] == "still looking"
        }));
    }

    // A reviewer that never calls the tool is nudged five rounds and then returns incomplete.
    let rounds = Arc::new(Mutex::new(0usize));
    let rounds_call = rounds.clone();
    let silent = GoalReviewDeps::new(
        String::new(),
        Arc::new(BTreeMap::<String, Arc<dyn Tool>>::new),
        Arc::new(move |_request| {
            let rounds_call = rounds_call.clone();
            Box::pin(async move {
                *rounds_call.lock().unwrap() += 1;
                Ok(GoalOnceResult {
                    text: "thinking".to_owned(),
                    steps: vec![GoalStep {
                        messages: vec![json!({"role": "assistant", "content": "thinking"})],
                    }],
                })
            })
        }),
    );
    let verdict = run_goal_review(
        GoalReviewInput {
            worker_session_id: "s".to_owned(),
            goal: "goal".to_owned(),
            answer: "answer".to_owned(),
            profile: None,
        },
        &silent,
        CancelToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(*rounds.lock().unwrap(), 5);
    assert_eq!(
        verdict,
        GoalVerdict::Incomplete {
            feedback: "The reviewer did not call review_result after 5 rounds.".to_owned()
        }
    );
}

#[tokio::test]
async fn goal_review_supports_completed_aborted_cancel_and_read_only_tools() {
    assert_eq!(
        filter_reviewer_tools(
            &[
                "read".to_owned(),
                "write".to_owned(),
                "search_files".to_owned(),
                "bash".to_owned(),
                "browser".to_owned(),
                "send_message".to_owned(),
            ],
            Some("codemode")
        ),
        vec!["read", "search_files", "bash", "browser", "codemode"]
    );
    let mut source = tool_map(&["read", "write", "bash", "browser", "send_message"]);
    source.insert("codemode".to_owned(), tool("codemode"));
    let filtered = filter_reviewer_tool_map(&source, Some(tool("codemode")));
    assert_eq!(
        filtered.keys().map(String::as_str).collect::<Vec<_>>(),
        vec!["bash", "browser", "codemode", "read"]
    );
    assert_eq!(
        kou::subagents::REVIEWER_CODEMODE_CORE_TOOL_NAMES,
        &["read", "search_files", "bash"]
    );

    for (args, expected) in [
        (json!({"verdict": "completed"}), GoalVerdict::Completed),
        (
            json!({"verdict": "aborted", "feedback": "needs a paid domain"}),
            GoalVerdict::Aborted {
                feedback: "needs a paid domain".to_owned(),
            },
        ),
    ] {
        let expected = expected.clone();
        let deps = GoalReviewDeps::new(
            "system",
            Arc::new(BTreeMap::<String, Arc<dyn Tool>>::new),
            Arc::new(move |request| {
                let args = args.clone();
                Box::pin(async move {
                    request
                        .tools
                        .get("review_result")
                        .unwrap()
                        .run(args)
                        .await
                        .unwrap();
                    Ok(GoalOnceResult::default())
                })
            }),
        );
        let verdict = run_goal_review(
            GoalReviewInput {
                worker_session_id: "s".to_owned(),
                goal: "g".to_owned(),
                answer: "a".to_owned(),
                profile: None,
            },
            &deps,
            CancelToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(verdict, expected);
    }

    let cancel = CancelToken::new();
    cancel.cancel("superseded");
    let deps = GoalReviewDeps::new(
        "system",
        Arc::new(BTreeMap::<String, Arc<dyn Tool>>::new),
        Arc::new(|_request| Box::pin(async { Err("must not call the model".to_owned()) })),
    );
    let error = run_goal_review(
        GoalReviewInput {
            worker_session_id: "s".to_owned(),
            goal: "g".to_owned(),
            answer: "a".to_owned(),
            profile: None,
        },
        &deps,
        cancel,
    )
    .await
    .unwrap_err();
    assert_eq!(error, "superseded");
}

#[tokio::test]
async fn llm_goal_reviewer_loops_a_goal_session_with_read_only_tools() {
    let dir = tempfile::tempdir().unwrap();
    let prompts: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let prompts_runner = prompts.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<SubagentOutcome>();
    let mut source = tool_map(&["read", "write", "bash", "send_message"]);
    source.insert("codemode".to_owned(), tool("codemode"));
    let reviewer_tools = Arc::new(filter_reviewer_tool_map(&source, Some(tool("codemode"))));
    let tools_seen: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let tools_seen_call = tools_seen.clone();
    let reviewer_deps = GoalReviewDeps::new(
        build_reviewer_system(),
        Arc::new(move || reviewer_tools.as_ref().clone()),
        Arc::new(move |request| {
            let tools_seen_call = tools_seen_call.clone();
            Box::pin(async move {
                tools_seen_call
                    .lock()
                    .unwrap()
                    .push(request.tools.keys().cloned().collect());
                let content = request.messages[0]["content"].as_str().unwrap_or("");
                let verdict_tool = request.tools.get("review_result").unwrap();
                if content.contains("partial") {
                    verdict_tool
                        .run(json!({"verdict": "incomplete", "feedback": "finish the remaining step"}))
                        .await
                        .unwrap();
                } else {
                    verdict_tool
                        .run(json!({"verdict": "completed"}))
                        .await
                        .unwrap();
                }
                Ok(GoalOnceResult::default())
            })
        }),
    );
    let reviewer: Arc<dyn GoalReviewer> = Arc::new(LlmGoalReviewer::new(reviewer_deps));
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(move |request, _cancel| {
            let prompts_runner = prompts_runner.clone();
            Box::pin(async move {
                let count = {
                    let mut list = prompts_runner.lock().unwrap();
                    list.push(request.task);
                    list.len()
                };
                Ok(WorkerReply::text(if count == 1 {
                    "partial"
                } else {
                    "complete"
                }))
            })
        }),
    )
    .with_reviewer(reviewer)
    .with_result_handler(Arc::new(move |outcome, _at, _session| {
        let tx = tx.clone();
        Box::pin(async move { tx.send(outcome).map_err(|error| error.to_string()) })
    }));

    let started = runtime
        .handle(
            "start",
            &json!({"prompt": "build the report", "goal": true}),
        )
        .await;
    let id = started.id.unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        outcome,
        SubagentOutcome {
            id: id.clone(),
            goal: "build the report".to_owned(),
            ok: true,
            result: "complete".to_owned(),
        }
    );
    assert_eq!(
        *prompts.lock().unwrap(),
        vec![
            "build the report".to_owned(),
            "finish the remaining step".to_owned()
        ]
    );
    let seen = tools_seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    for keys in seen.iter() {
        let mut sorted = keys.clone();
        sorted.sort();
        assert_eq!(sorted, vec!["bash", "codemode", "read", "review_result"]);
    }
    assert_eq!(
        SessionStore::open(open_db(dir.path()).unwrap())
            .default_session_id()
            .unwrap(),
        "kou"
    );
    assert_eq!(
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn delegate_task_filter_excludes_recursion_and_limits_routine_to_inspection() {
    let active = tool_map(&[
        "read",
        "write",
        "delegate_task",
        "send_message",
        "routine",
        "call",
        "clarify",
        "widget",
        "speak",
        "computer",
    ]);
    let filtered = filter_delegate_task_tool_map(&active, None);
    let names: Vec<&str> = filtered.keys().map(String::as_str).collect();
    assert!(names.contains(&"read"));
    assert!(names.contains(&"computer"));
    for excluded in [
        "delegate_task",
        "send_message",
        "call",
        "clarify",
        "widget",
        "speak",
    ] {
        assert!(!names.contains(&excluded), "{excluded}");
    }
    let routine = filtered.get("routine").unwrap();
    let denied = routine.run(json!({"action": "create"})).await.unwrap();
    assert!(denied.content.contains("Only list and get_state"));
    let allowed = routine
        .run(json!({"action": "get_state", "name": "daily"}))
        .await
        .unwrap();
    assert!(allowed.content.contains("get_state"));
    assert!(allowed.content.contains("daily"));

    let narrowed = filter_delegate_task_tool_map(&active, Some(&["read".to_owned()]));
    assert_eq!(
        narrowed.keys().map(String::as_str).collect::<Vec<_>>(),
        vec!["read"]
    );
}
