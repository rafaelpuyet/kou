// Routine definitions, schedules, state, execution, notifications and scheduling.
pub mod cron;
pub mod defaults;
pub mod executions;
pub mod jobs;
pub mod jobs_message;
pub mod jobs_prompts;
pub mod jobs_types;
pub mod lifecycle;
pub mod lock;
pub mod manual_run;
pub mod model;
pub mod native;
mod normalize;
pub mod notification_batch;
pub mod notification_collector;
pub mod notification_inbox;
pub mod notification_turns;
pub mod notifications_config;
pub mod one_shot;
pub mod path_repair;
pub mod registry_catchup;
pub mod runner_core;
pub mod runner_helpers;
mod runner_model;
mod runner_route;
mod runner_state;
pub mod runner_sync;
pub mod runner_types;
pub mod schedule;
pub mod scheduler;
pub mod script_failure;
pub mod script_runner;
pub mod sessions;
pub mod state;
pub mod store;
pub mod time;
pub mod title;
pub mod tool;
mod tool_actions;
pub mod tool_helpers;
pub mod tool_schema;
pub mod validate;

pub use cron::{CronError, CronExpression};
pub use defaults::{
    DREAMING_NAME, DREAMING_PROMPT, JOURNAL_CLOSE_NAME, default_dreaming_record,
    default_journal_close_record, default_routine_records,
};
pub use executions::{
    ExecutionRange, RecentRoutineResult, RoutineExecution, append_execution,
    build_dreaming_evidence, read_executions, read_executions_in_range, recent_results,
};
pub use jobs::{
    ConversationEntry, RoutineMessageOptions, build_routine_user_message,
    can_choose_routine_profile, define_routine_job, effective_routine_profile,
    format_chat_snapshot, format_routine_timing, is_valid_routine_name, is_valid_skill_name,
    is_valid_view, job_def_from_job, preflight_routine_skills, resolve_routine_skills,
    routine_empty_output_reason, routine_session_destination, routine_skill_config_reader,
    routine_skill_resolver, routine_title, routine_title_code,
};
pub use jobs_prompts::{DREAMING_RESULT, MANUAL_RESULT, ROUTINE_WORK};
pub use jobs_types::{ResolvedRoutineSkill, RoutineSkillConfigReader, RoutineSkillResolver};
pub use lifecycle::{
    SavedRoutine, restore_routines, restore_routines_at, set_routine_profile, take_routines,
};
pub use lock::{DEFAULT_LOCK_STALE_MS, TickLock, acquire_tick_lock, tick_lock_file};
pub use manual_run::{ManualRoutineRunResult, run_manual_routine};
pub use model::{
    RoutineJob, RoutineJobDef, RoutineJobPatch, RoutineNotifications, RoutinePathRepair,
    RoutineView, ViewFormat,
};
pub use native::{
    JournalReadyFn, NativeJobFn, NativeRoutines, create_native_routines, dreaming_close_outcome,
    ensure_journal_progress, execute_internal_routine, finish_dreaming_run, journal_schedule,
    run_journal_close,
};
pub use notification_batch::{
    NotificationBatch, NotificationBatchEvent, NotificationCase, NotificationEvent,
    notification_case_text, notification_event_payload, parse_notification_batch,
};
pub use notification_collector::{
    CollectorDeps, NotificationCollector, create_notification_collector,
};
pub use notification_inbox::{
    NotificationCaseRef, NotificationInboxJob, delete_notification_inbox, get_notification_case,
    get_notification_cursor, ingest_notification_batch, list_dispatched_notification_cases,
    list_notification_cases, mark_notification_dispatched, release_notification_dispatch,
};
pub use notification_turns::{
    NOTIFICATION_MESSAGE_NAME, ParsedNotificationTurnId, is_shutdown_error, notification_timestamp,
    notification_turn_id, notification_turn_id_for_case, notification_version_tag,
    parse_notification_turn_id, save_notification_result,
};
pub use notifications_config::validate_notifications_config;
pub use path_repair::{
    ExecutionOutcome, PathRepairInput, read_path_repairs, repair_routine_path, repair_saved_path,
    undo_routine_path_repair, undo_saved_path,
};
pub use runner_core::{
    RoutineCoreRunner, job_outcome_from_tick, run_routine_job, run_routine_tick, tick_result,
};
pub use runner_helpers::{get_main_model, recoverable_routine_session, routine_failure};
pub use runner_types::{
    ChannelDelivery, RoutineDeliveryTarget, RoutineExecuteFn, RoutineExecuteOptions,
    RoutineModelErrorFn, RoutineNotification, RoutineNotifyFn, RoutineReportErrorFn,
    RoutineRunnerDeps, RoutineRunnerTick, RoutineSyncDeps,
};
pub use schedule::{
    Schedule, compute_next_run_at, compute_previous_run_at, describe_schedule, next_run_at,
    previous_run_at,
};
pub use scheduler::{
    JobOutcome, JobStatus, RoutineRunner, RoutineScheduler, RunOutcome, TickReport,
};
pub use script_failure::{
    WakeAgent, close_script_failure, prune_script_failures, report_script_failure,
};
pub use script_runner::{
    RoutineScriptResult, RoutineScriptRunner, ScriptRunOptions, WakeGate, authorized_script_runner,
    default_script_runner, parse_wake_gate, script_failure_text,
};
pub use sessions::{
    NotificationMarker, RoutinePhase, RoutineReport, RoutineSession, SavedCall, SharedReport,
    SharedSession, active_routine_session, begin_routine_session, end_manual_routine,
    finish_routine_call, latest_routine_session, list_active_routine_sessions,
    manual_routine_running, notification_session, read_chat_snapshot, record_routine_turn,
    save_routine_call, save_routine_session, start_manual_routine,
};
pub use state::{
    ABSOLUTE_MAX_ENTRIES, DEFAULT_MAX_ENTRIES, StateEntry, clear_state, delete_state,
    effective_max_entries, format_state_for_prompt, load_state, log_state, read_raw_state,
    restore_raw_state, state_file_path,
};
pub use store::{
    create_routine_job, delete_routine_job, ensure_internal_routine_jobs, load_routine_jobs,
    next_run_for, pause_routine_job, remove_routine_job, resume_routine_job, routine_job_version,
    routine_jobs_file, save_routine_jobs, seed_default_routine_jobs, update_routine_job,
};
pub use title::{one_line, routine_title as routine_title_from_code};
pub use tool::{OWN_CARD, RoutineTool, routine_tool};
pub use tool_schema::{
    RoutineJobToolDeps, RoutineToolInput, RoutineWidgetInput, input_schema, parse_tool_input,
};
pub use validate::{
    define_routine_job as define_job, is_valid_routine_name as valid_routine_name,
    is_valid_skill_name as valid_skill_name, validate_notifications,
};

#[derive(Debug, thiserror::Error)]
pub enum RoutineError {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Storage(#[from] crate::storage::StorageError),
    #[error(transparent)]
    Session(#[from] crate::session::SessionError),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Cron(#[from] CronError),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Corrupt(String),
}

pub(crate) fn system_routine_message(name: &str, verb: &str) -> String {
    format!(
        "\"{name}\" is a system routine and cannot be {verb} — system routines are always active."
    )
}
