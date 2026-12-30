//! Subagent sessions: durable registry, run lifecycle, goal review, result delivery,
//! concurrency pooling and the delegate_task tool over an injected model runtime.
pub mod actions;
pub mod delivery;
pub mod fork_chain;
pub mod goal;
pub mod lifecycle;
pub mod parent_delivery;
pub mod pool;
pub mod run_delivery;
pub mod runs;
pub mod runtime;
pub mod sessions;
pub mod state;
pub mod tools;

pub use delivery::{
    NoticeMessage, NoticeScheduler, PendingSubagentResult, ResultHandler, SUBAGENT_MESSAGE_NAME,
    SubagentDelivery, list_pending_subagent_results, record_pending_subagent_result,
    remove_pending_subagent_result, subagent_notice_message, subagent_result_message,
    subagent_result_tag, subagent_result_trigger,
};
pub use fork_chain::{
    DelegateTaskForkFn, ForkCallOptions, ForkEnv, ForkModelResolver, ForkProvider, ForkRunFn,
    ResolvedForkModel, SubagentForkChainDeps, SubagentForkOptions, create_subagent_fork_fn,
};
pub use goal::{
    FnReviewer, GOAL_REVIEW_MAX_STEPS, GoalModelCall, GoalModelRequest, GoalOnceResult,
    GoalReviewDeps, GoalReviewInput, GoalReviewer, GoalStep, GoalVerdict, LlmGoalReviewer,
    REVIEW_RESULT_TOOL, REVIEWER_CODEMODE_CORE_TOOL_NAMES, build_reviewer_system,
    create_review_result_tool, filter_reviewer_tool_map, filter_reviewer_tools, run_goal_review,
};
pub use lifecycle::{FnRunner, TurnRunner, WorkerReply, WorkerRequest};
pub use parent_delivery::{ParentDelivery, ParentDeliveryOutcome, deliver_to_parent};
pub use pool::{SubagentOutcome, WorkerPool, format_subagent_result};
pub use run_delivery::finish_run_delivery;
pub use runs::{RunPhase, SubagentRun, clear_subagent_run, list_subagent_runs, save_subagent_run};
pub use runtime::{
    ActiveChangeHandler, ActiveSubagent, CancelToken, DelegateRuntime, DelegateScope,
};
pub use sessions::{
    AgentSession, AgentSessionState, SessionSpec, SessionView, clear_turn_checkpoint,
    count_sessions, create_session, delete_session, get_session, increment_runs, list_sessions,
    load_transcript, now_iso, random_uuid, set_session_error, set_session_goal,
    set_session_profile, sweep_expired_sessions, touch_session, update_session_state,
};
pub use tools::{
    DELEGATE_TASK_DEFAULT_MAX_OUTPUT_CHARS, DELEGATE_TASK_MAX_CONTEXT_CHARS,
    DELEGATE_TASK_MAX_GOAL_CHARS, DELEGATE_TASK_MAX_SESSIONS, DELEGATION_SYSTEM,
    DelegateTaskResult, DelegateTaskTool, SharedDelegateTaskTool, delegate_task_description,
    delegate_task_description_with, delegate_task_schema, filter_delegate_task_tool_map,
    inspect_routines_tool,
};
