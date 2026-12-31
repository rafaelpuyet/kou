//! Routine scheduler loop: keeps the plan synced with the store, ticks due jobs, polls
//! notification intakes and dispatches ready cases to isolated runs or a bound chat turn.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use futures_util::stream::{FuturesUnordered, StreamExt};
use tokio::sync::Notify;
use tokio::task::{JoinHandle, JoinSet};

use crate::gateway::turn::TurnRunner;
use crate::llm::stream::Transport;
use crate::routine::notification_collector::{CodemodeRunnerFn, CollectorDispatchFn};
use crate::routine::runner_sync::sync_routine_registry_with_native;
use crate::routine::scheduler::{FinishedRun, RunFuture};
use crate::routine::{
    CollectorDeps, NotificationCollector, RoutineCoreRunner, RoutineJob, RoutineNotifyFn,
    RoutineRunner, RoutineRunnerDeps, RoutineScheduler, create_native_routines,
    defaults::JOURNAL_CLOSE_NAME, load_routine_jobs, routine_session_destination,
};
use crate::tools::{TodoFollowupScheduler, Tool};

use super::gateway::GatewayBinding;
use super::routine::{RoutineAgent, job_active, recovery};

/// Owns the scheduler task and the runner deps shared with the routine tool.
pub struct RoutineRuntime<T: Transport> {
    pub agent: Arc<RoutineAgent<T>>,
    pub deps: Arc<RoutineRunnerDeps>,
    pub runner: Arc<dyn RoutineRunner>,
    pub binding: GatewayBinding,
    tasks: Arc<TodoFollowupScheduler>,
    compaction: Arc<dyn TurnRunner>,
    pub(super) stopping: Arc<std::sync::atomic::AtomicBool>,
    notices: Mutex<JoinSet<()>>,
    stop_notify: Arc<Notify>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl<T: Transport + Clone + 'static> RoutineRuntime<T> {
    pub fn new(
        agent: Arc<RoutineAgent<T>>,
        notify: RoutineNotifyFn,
        binding: GatewayBinding,
        compaction: Arc<dyn TurnRunner>,
    ) -> Self {
        let tasks = agent.todo_followup(notify.clone());
        let mut deps = agent.runner_deps(notify);
        deps.report_error = Some(binding.routine_error());
        deps.wake_agent = Some(agent.waker(binding.clone()));
        let deps = Arc::new(deps);
        let runner: Arc<dyn RoutineRunner> = Arc::new(RoutineCoreRunner::new((*deps).clone()));
        let stopping = agent.stopping.clone();
        RoutineRuntime {
            agent,
            deps,
            runner,
            binding,
            tasks,
            compaction,
            stopping,
            notices: Mutex::default(),
            stop_notify: Arc::new(Notify::new()),
            handle: Mutex::new(None),
        }
    }

    pub fn start(self: &Arc<Self>) {
        let Ok(mut slot) = self.handle.lock() else {
            return;
        };
        if slot.is_some() {
            return;
        }
        self.tasks.start();
        let service = self.clone();
        *slot = Some(tokio::spawn(async move {
            service.run_loop().await;
        }));
    }

    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.tasks.stop();
        self.stop_notify.notify_waiters();
    }

    pub async fn drain(&self) {
        let handle = self.handle.lock().ok().and_then(|mut slot| slot.take());
        if let Some(handle) = handle {
            let _ = handle.await;
        }
        let mut notices =
            std::mem::take(&mut *self.notices.lock().unwrap_or_else(PoisonError::into_inner));
        while notices.join_next().await.is_some() {}
    }

    /// Work that outlives the tick that started it and is waited for when the server stops.
    pub(super) fn track(&self, work: impl Future<Output = ()> + Send + 'static) {
        let mut notices = self.notices.lock().unwrap_or_else(PoisonError::into_inner);
        while notices.try_join_next().is_some() {}
        notices.spawn(work);
    }

    async fn run_loop(self: &Arc<Self>) {
        let data_dir = self.agent.data_dir.clone();
        let policy = Some(self.agent.policy.clone());
        let workdir_root = Some(self.agent.cwd.clone());
        let dispatch_service = self.clone();
        let dispatch: CollectorDispatchFn = Arc::new(move |job, item| {
            let service = dispatch_service.clone();
            Box::pin(async move { service.dispatch_notification(&job, item) })
        });
        let active_dir = data_dir.clone();
        let collector = NotificationCollector::new(CollectorDeps {
            data_dir: data_dir.clone(),
            workdir_root,
            policy,
            dispatch: Some(dispatch),
            run_codemode: codemode_runner(
                self.agent.registry.get(crate::codemode::CODEMODE_TOOL_NAME),
            ),
            is_active: Arc::new(move |job| {
                job_active(&active_dir, &job.name, &job.updated_at).is_some()
            }),
        });
        let native = create_native_routines(&data_dir, Some(self.agent.memory_opts.clone()));
        let mut scheduler = RoutineScheduler::new(data_dir.clone(), self.runner.clone());
        let mut running: FuturesUnordered<RunFuture> = FuturesUnordered::new();
        let mut manual_runs = tokio::task::JoinSet::new();
        let records = recovery::settle_one_shots(&data_dir);
        let planned = recovery::plannable(&data_dir, records.clone());
        sync_routine_registry_with_native(&mut scheduler, &planned, &self.deps, &native);
        scheduler.start();
        running.extend(recovery::resume_scheduled(
            &data_dir,
            &mut scheduler,
            &records,
        ));
        recovery::resume_manual(&self.agent, &scheduler, &records, &mut manual_runs);
        self.recover_notifications(&load_routine_jobs(&data_dir).unwrap_or_default());
        self.publish_statuses(&scheduler);
        let names: Vec<_> = scheduler
            .list_status()
            .into_iter()
            .map(|job| job.name)
            .collect();
        crate::log_info!("[routine] active jobs: {}", or_none(&names));
        let mut plan = tokio::time::interval(Duration::from_millis(500));
        plan.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        let mut next_notify: BTreeMap<String, (String, i64)> = BTreeMap::new();
        let in_flight: Arc<Mutex<BTreeSet<String>>> = Arc::new(Mutex::new(BTreeSet::new()));
        let sync_notify = self.agent.sync.clone();
        loop {
            if self.stopping.load(Ordering::SeqCst) {
                break;
            }
            tokio::select! {
                _ = self.stop_notify.notified() => break,
                Some(finished) = running.next() => {
                    self.compact_after(&finished);
                    running.extend(record_finished(&mut scheduler, finished));
                    self.publish_statuses(&scheduler);
                    continue;
                }
                _ = sync_notify.notified() => {}
                _ = plan.tick() => {}
            }
            if self.stopping.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(records) = load_routine_jobs(&data_dir) {
                let records = recovery::plannable(&data_dir, records);
                sync_routine_registry_with_native(&mut scheduler, &records, &self.deps, &native);
                self.drive_collectors(&records, &collector, &mut next_notify, &in_flight);
                self.publish_statuses(&scheduler);
            }
            match scheduler.begin_tick(chrono::Local::now()) {
                Ok(started) => running.extend(started.into_iter().flatten()),
                Err(error) => crate::log_warn!("[routines] tick failed: {error}"),
            }
            self.publish_statuses(&scheduler);
        }
        scheduler.stop();
        while let Some(finished) = running.next().await {
            running.extend(record_finished(&mut scheduler, finished));
        }
        while manual_runs.join_next().await.is_some() {}
    }

    /// What a routine sent may have filled the chat: it is summarized before its next turn.
    fn compact_after(&self, finished: &FinishedRun) {
        if finished.name == JOURNAL_CLOSE_NAME {
            return;
        }
        let session =
            routine_session_destination(&self.agent.data_dir, finished.session_id.as_deref());
        let (binding, runner) = (self.binding.clone(), self.compaction.clone());
        tokio::spawn(async move {
            let _ = binding
                .schedule_with(runner, session, String::new(), "compaction".to_owned())
                .await;
        });
    }

    fn drive_collectors(
        self: &Arc<Self>,
        records: &[RoutineJob],
        collector: &NotificationCollector,
        next_notify: &mut BTreeMap<String, (String, i64)>,
        in_flight: &Arc<Mutex<BTreeSet<String>>>,
    ) {
        let now = chrono::Utc::now().timestamp_millis();
        let mut active: BTreeSet<String> = BTreeSet::new();
        for job in records {
            let Some(config) = &job.notifications else {
                continue;
            };
            if job.paused || job.name.trim().is_empty() {
                continue;
            }
            active.insert(job.name.clone());
            let entry = next_notify.get(&job.name);
            let changed = entry.is_none_or(|(updated, _)| updated != &job.updated_at);
            if changed {
                let interval = config.interval_ms.max(1000);
                next_notify.insert(job.name.clone(), (job.updated_at.clone(), now + interval));
                continue;
            }
            let Some((_, due)) = next_notify.get(&job.name) else {
                continue;
            };
            if now < *due {
                continue;
            }
            let already = {
                let mut guard = in_flight
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                !guard.insert(job.name.clone())
            };
            if already {
                continue;
            }
            let interval = config.interval_ms.max(1000);
            if let Some(slot) = next_notify.get_mut(&job.name) {
                slot.1 = now + interval;
            }
            let collect_job = job.clone();
            let collector = collector.clone();
            let in_flight = in_flight.clone();
            let name = job.name.clone();
            let service = self.clone();
            tokio::spawn(async move {
                let result = collector.collect(collect_job.clone()).await;
                service.collected(&collect_job, result).await;
                in_flight
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&name);
            });
        }
        next_notify.retain(|name, _| active.contains(name));
    }

    fn publish_statuses(&self, scheduler: &RoutineScheduler) {
        if let Ok(mut slot) = self.agent.statuses.lock() {
            *slot = scheduler.list_status();
        }
    }
}

fn or_none(names: &[String]) -> String {
    if names.is_empty() {
        "none".to_owned()
    } else {
        names.join(",")
    }
}

fn record_finished(scheduler: &mut RoutineScheduler, finished: FinishedRun) -> Vec<RunFuture> {
    let name = finished.name.clone();
    let (outcome, released) = scheduler.finish(finished);
    if let Err(error) = outcome {
        crate::log_warn!("[routine] failed to record {name}: {error}");
    }
    released
}

/// Runs a notification collector script in the composed codemode sandbox.
fn codemode_runner(tool: Option<Arc<dyn Tool>>) -> Option<CodemodeRunnerFn> {
    let tool = tool?;
    Some(Arc::new(move |code: String| {
        let tool = tool.clone();
        Box::pin(async move {
            let output = tool
                .run(serde_json::json!({"action": "run", "code": code}))
                .await
                .map_err(|error| error.to_string())?;
            let reply: serde_json::Value = serde_json::from_str(&output.content)
                .map_err(|error| format!("codemode result is not valid JSON: {error}"))?;
            if reply.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
                return Err(reply
                    .get("error")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("The notification collector failed.")
                    .to_owned());
            }
            let raw = reply
                .get("output")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("null");
            Ok(serde_json::from_str(raw).unwrap_or(serde_json::Value::Null))
        })
    }))
}
