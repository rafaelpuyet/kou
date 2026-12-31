//! The routine agent: shared model loop pieces, prompt, tool and runner dependencies.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::app::EnvLookup;
use crate::app::routine::RoutineRefs;
use crate::app::{ProfileHealth, RoutineModelChoice};
use crate::config::Config;
use crate::config::model_profiles::{ModelProfiles, current_model_profiles, find_model_profile_id};
use crate::llm::catalog::ProviderCatalog;
use crate::llm::stream::Transport;
use crate::memory::{ActivityReportOptions, MemoryOptions, append_activity_report};
use crate::routine::jobs_types::RoutineSkillDeps;
use crate::routine::tool_schema::RoutineJobToolDeps;
use crate::routine::{
    JobStatus, RoutineExecuteFn, RoutineJob, RoutineModelErrorFn, RoutineNotifyFn,
    RoutineRunnerDeps, RoutineSkillConfigReader, RoutineSkillResolver, routine_skill_config_reader,
    routine_skill_resolver,
};
use crate::session::{LEGACY_SESSION_ID, SessionStore};
use crate::storage::open_db;
use crate::subagents::DelegateRuntime;
use crate::tools::base_ui::WidgetDesigner;
use crate::tools::registry::{Approver, ToolRegistry};
use crate::tools::{Policy, PreApprover};

use super::super::live::RuntimeSettings;
use super::routine_model_choice;

fn default_session_id(data_dir: &Path) -> String {
    open_db(data_dir)
        .ok()
        .and_then(|db| SessionStore::open(db).default_session_id().ok())
        .unwrap_or_else(|| LEGACY_SESSION_ID.to_owned())
}
pub struct RoutineAgentParts<T: Transport> {
    pub config: Config,
    pub cwd: PathBuf,
    pub data_dir: PathBuf,
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub model_profiles: ModelProfiles,
    pub default_profile: String,
    pub env: EnvLookup,
    pub registry: Arc<ToolRegistry>,
    pub policy: Policy,
    pub max_iterations: usize,
    pub skills_dirs: Vec<PathBuf>,
    pub designer: Option<Arc<dyn WidgetDesigner>>,
    pub statuses: Arc<Mutex<Vec<JobStatus>>>,
    pub sync: Arc<tokio::sync::Notify>,
    pub refs: RoutineRefs,
    pub live: Arc<RuntimeSettings>,
    pub stopping: Arc<AtomicBool>,
    pub approver: Option<Arc<dyn Approver>>,
    pub pre_approver: Option<Arc<dyn PreApprover>>,
    pub health: Arc<ProfileHealth>,
    pub subagents: Option<DelegateRuntime>,
    pub memory_opts: MemoryOptions,
}

pub struct RoutineAgent<T: Transport> {
    pub config: Config,
    pub cwd: PathBuf,
    pub data_dir: PathBuf,
    pub memory_opts: MemoryOptions,
    pub memory_dir: String,
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub model_profiles: ModelProfiles,
    pub default_profile: String,
    pub env: EnvLookup,
    pub registry: Arc<ToolRegistry>,
    pub policy: Policy,
    pub max_iterations: usize,
    pub skills_dirs: Vec<PathBuf>,
    pub designer: Option<Arc<dyn WidgetDesigner>>,
    pub statuses: Arc<Mutex<Vec<JobStatus>>>,
    pub sync: Arc<tokio::sync::Notify>,
    pub refs: RoutineRefs,
    pub live: Arc<RuntimeSettings>,
    pub stopping: Arc<AtomicBool>,
    pub approver: Option<Arc<dyn Approver>>,
    pub pre_approver: Option<Arc<dyn PreApprover>>,
    pub health: Arc<ProfileHealth>,
    pub subagents: Option<DelegateRuntime>,
    pub(super) running: super::run_guard::RunningRuns,
}

impl<T: Transport + Clone + 'static> RoutineAgent<T> {
    pub fn new(parts: RoutineAgentParts<T>) -> Arc<Self> {
        Arc::new(RoutineAgent {
            memory_dir: crate::app::system::memory_dir(&parts.config, &parts.data_dir)
                .to_string_lossy()
                .into_owned(),
            memory_opts: parts.memory_opts.clone(),
            config: parts.config,
            cwd: parts.cwd,
            data_dir: parts.data_dir,
            transport: parts.transport,
            catalog: parts.catalog,
            model_profiles: parts.model_profiles,
            default_profile: parts.default_profile,
            env: parts.env,
            registry: parts.registry,
            policy: parts.policy,
            max_iterations: parts.max_iterations,
            skills_dirs: parts.skills_dirs,
            designer: parts.designer,
            statuses: parts.statuses,
            sync: parts.sync,
            refs: parts.refs,
            live: parts.live,
            stopping: parts.stopping,
            approver: parts.approver,
            pre_approver: parts.pre_approver,
            health: parts.health,
            subagents: parts.subagents,
            running: Default::default(),
        })
    }

    pub(super) fn current_profiles(&self) -> ModelProfiles {
        current_model_profiles(&self.cwd, &self.model_profiles)
    }

    pub fn model_choice(&self, profile: Option<&str>) -> RoutineModelChoice {
        routine_model_choice(&self.current_profiles(), &self.default_profile, profile)
    }

    pub fn executor(self: &Arc<Self>) -> RoutineExecuteFn {
        let agent = self.clone();
        Arc::new(move |job, user_message, opts| {
            let agent = agent.clone();
            Box::pin(async move { agent.run_job(job, user_message, opts).await })
        })
    }

    pub fn routine_tool_deps(
        &self,
        run: Option<(
            &RoutineJob,
            Option<Arc<Mutex<crate::routine::RoutineReport>>>,
        )>,
    ) -> RoutineJobToolDeps {
        let default_profile = self.default_profile.clone();
        let main_model = self.model_choice(None).model;
        let names_cwd = self.cwd.clone();
        let names_fallback = self.model_profiles.clone();
        let profile_names_fn: Arc<dyn Fn() -> Vec<String> + Send + Sync> = Arc::new(move || {
            current_model_profiles(&names_cwd, &names_fallback)
                .values()
                .map(|profile| profile.name.clone())
                .collect()
        });
        let profile_names = profile_names_fn();
        let error_cwd = self.cwd.clone();
        let error_profiles = self.model_profiles.clone();
        let error_default = default_profile.clone();
        let get_model_error: RoutineModelErrorFn = Arc::new(move |profile| {
            let profiles = current_model_profiles(&error_cwd, &error_profiles);
            routine_model_choice(&profiles, &error_default, profile).model_error
        });
        let id_cwd = self.cwd.clone();
        let id_profiles = self.model_profiles.clone();
        let profile_id_for: crate::routine::tool_schema::RoutineProfileIdFn =
            Arc::new(move |input: &str| {
                let profiles = current_model_profiles(&id_cwd, &id_profiles);
                find_model_profile_id(&profiles, input)
            });
        let name_cwd = self.cwd.clone();
        let name_profiles = self.model_profiles.clone();
        let model_name_for: crate::routine::tool_schema::RoutineModelNameFn =
            Arc::new(move |profile: Option<&str>| {
                let profiles = current_model_profiles(&name_cwd, &name_profiles);
                routine_model_choice(&profiles, &default_profile, profile).model
            });
        let refs = self.refs.clone();
        let execute: RoutineExecuteFn = Arc::new(move |job, message, opts| {
            let refs = refs.clone();
            Box::pin(async move {
                match refs.executor() {
                    Some(executor) => executor(job, message, opts).await,
                    None => Err("routine executor not ready".to_owned()),
                }
            })
        });
        let statuses = self.statuses.clone();
        let status: Arc<dyn Fn() -> Vec<JobStatus> + Send + Sync> = Arc::new(move || {
            statuses
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        });
        let sync = self.sync.clone();
        let on_change: crate::routine::tool_schema::RoutineOnChangeFn =
            Arc::new(move |_records| sync.notify_waiters());
        let draw_widget = self.designer.clone().map(|designer| {
            let draw: crate::routine::tool_schema::RoutineDrawWidgetFn =
                Arc::new(move |title, brief| {
                    let designer = designer.clone();
                    Box::pin(async move { designer.widget(&title, &brief).await.ok().flatten() })
                });
            draw
        });
        let journal_dir = self.data_dir.clone();
        let journal_opts = self.memory_opts.clone();
        let append_dreaming_journal: crate::routine::tool_schema::RoutineAppendJournalFn =
            Arc::new(move |summary| {
                let dir = journal_dir.clone();
                let opts = journal_opts.clone();
                Box::pin(async move {
                    let date = crate::config::clock::local_dmy_now();
                    append_activity_report(
                        &dir,
                        &date,
                        &format!("[dreaming] {summary}"),
                        Some(&opts),
                        Some(&format!("dreaming:{date}")),
                        Some(ActivityReportOptions {
                            routine: Some("dreaming".to_owned()),
                            source: Some("routine".to_owned()),
                            ..ActivityReportOptions::default()
                        }),
                    )
                    .map(|_| ())
                    .map_err(|error| error.to_string())
                })
            });
        let skill_deps = RoutineSkillDeps {
            data_dir: self.data_dir.clone(),
            skills_dir: Some(self.skills_dirs.clone()),
            read_skill: None,
            read_config: None,
        };
        let read_skill: RoutineSkillResolver = routine_skill_resolver(&skill_deps);
        let read_config: RoutineSkillConfigReader = routine_skill_config_reader(&skill_deps);
        let has_run = run.is_some();
        let (routine_run_name, routine_report) = match run {
            Some((job, report)) => (Some(job.name.clone()), report),
            None => (None, None),
        };
        RoutineJobToolDeps {
            data_dir: self.data_dir.clone(),
            recover_sessions: true,
            main_model: Some(main_model),
            get_model_error: Some(get_model_error),
            profile_names: Some(profile_names),
            profile_names_fn: Some(profile_names_fn),
            profile_id_for: Some(profile_id_for),
            model_name_for: Some(model_name_for),
            agent_id: Some(default_session_id(&self.data_dir)),
            workdir_root: Some(self.cwd.clone()),
            skills_dir: Some(self.skills_dirs.clone()),
            read_skill: Some(read_skill),
            read_config: Some(read_config),
            execute: Some(execute),
            status: Some(status),
            on_change: Some(on_change),
            draw_widget,
            now: None,
            policy: Some(self.policy.clone()),
            readable_repair_path: None,
            append_dreaming_journal: Some(append_dreaming_journal),
            routine_run_name,
            routine_report,
            non_interactive: has_run,
        }
    }

    pub fn runner_deps(self: &Arc<Self>, notify: RoutineNotifyFn) -> RoutineRunnerDeps {
        let data_dir = self.data_dir.clone();
        let skills_dirs = self.skills_dirs.clone();
        let get_model_error_self = self.clone();
        let get_model_error: RoutineModelErrorFn =
            Arc::new(move |profile| get_model_error_self.model_choice(profile).model_error);
        let stopping = self.stopping.clone();
        let skill_deps = RoutineSkillDeps {
            data_dir: data_dir.clone(),
            skills_dir: Some(skills_dirs.clone()),
            read_skill: None,
            read_config: None,
        };
        RoutineRunnerDeps {
            data_dir: data_dir.clone(),
            recover_sessions: true,
            agent_id: default_session_id(&data_dir),
            workdir_root: Some(self.cwd.clone()),
            main_model: Some(self.model_choice(None).model),
            get_model_error: Some(get_model_error),
            skills_dir: Some(skills_dirs),
            read_skill: Some(routine_skill_resolver(&skill_deps)),
            read_config: Some(routine_skill_config_reader(&skill_deps)),
            execute: Some(self.executor()),
            notify: Some(notify),
            health: Some(self.health.clone()),
            report_error: None,
            wake_agent: None,
            run_script: None,
            policy: Some(self.policy.clone()),
            script_timeout_ms: None,
            now: None,
            stopping: Some(Arc::new(move || stopping.load(Ordering::SeqCst))),
            trace: None,
        }
    }
}
