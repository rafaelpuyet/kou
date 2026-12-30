use super::RoutineError;
use super::model::{
    RoutineJob, RoutineJobDef, RoutineNotifications, RoutinePathRepair, RoutineView,
};
use super::schedule::Schedule;
use super::time::parse_instant;

pub fn is_valid_routine_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

pub fn is_valid_skill_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    let rest: Vec<char> = chars.collect();
    (1..=60).contains(&rest.len())
        && rest
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_' || *c == '-')
}

fn is_valid_session_id(value: &str) -> bool {
    let count = value.chars().count();
    (1..=120).contains(&count)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':' || c == '-')
}

pub fn is_valid_view(view: &RoutineView) -> Result<(), String> {
    if view.title.trim().is_empty() {
        return Err("title is empty".to_owned());
    }
    let code = view.code.trim();
    if code.is_empty() {
        return Err("code is empty".to_owned());
    }
    if view.code.chars().count() > 200_000 {
        return Err(format!(
            "code exceeds 200000 characters ({})",
            view.code.chars().count()
        ));
    }
    if view.code.to_ascii_lowercase().contains("file://") {
        return Err("local file references are not available in widgets".to_owned());
    }
    Ok(())
}

fn valid_script_path(path: &str) -> bool {
    let count = path.chars().count();
    if !(1..=256).contains(&count) || !path.ends_with(".mjs") {
        return false;
    }
    path.split('/').all(|part| {
        !part.is_empty()
            && part.trim() == part
            && !part.ends_with('.')
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ' ' | '-'))
    })
}

pub fn validate_notifications(notifications: &mut RoutineNotifications) -> Result<(), String> {
    if !valid_script_path(&notifications.script_path) {
        return Err(
            "Provide a relative .mjs path inside the profile data directory using forward slashes."
                .to_owned(),
        );
    }
    if let Some(runtime) = &notifications.runtime
        && runtime != "node"
        && runtime != "codemode"
    {
        return Err(format!("invalid notification runtime: {runtime}"));
    }
    if notifications.interval_ms < 1000 {
        return Err("notification intervalMs must be at least 1000".to_owned());
    }
    notifications.prompt = notifications.prompt.trim().to_owned();
    if notifications.prompt.is_empty() || notifications.prompt.chars().count() > 8000 {
        return Err("notification prompt must have 1 to 8000 characters".to_owned());
    }
    if let Some(target) = &notifications.target
        && target != "isolated"
        && target != "session"
    {
        return Err(format!("invalid notification target: {target}"));
    }
    if let Some(cooldown) = notifications.cooldown_ms
        && cooldown < 1000
    {
        return Err("notification cooldownMs must be at least 1000".to_owned());
    }
    if let Some(max_wait) = notifications.max_wait_ms
        && max_wait < 1000
    {
        return Err("notification maxWaitMs must be at least 1000".to_owned());
    }
    if notifications.max_wait_ms.is_some() && notifications.cooldown_ms.is_none() {
        return Err(
            "maxWaitMs needs cooldownMs: without a cooldown each event dispatches on its own."
                .to_owned(),
        );
    }
    if let Some(cooldown) = notifications.cooldown_ms {
        let minimum = notifications.interval_ms.saturating_mul(2);
        if minimum > cooldown {
            return Err(format!(
                "cooldownMs must be at least twice intervalMs ({minimum} ms) so the collector sees another event before closing the window."
            ));
        }
        if let Some(max_wait) = notifications.max_wait_ms
            && max_wait < cooldown
        {
            return Err("maxWaitMs cannot be shorter than cooldownMs.".to_owned());
        }
    }
    Ok(())
}

pub fn path_repairs_valid(repairs: &[RoutinePathRepair]) -> bool {
    repairs.iter().all(|repair| {
        !repair.old_path.is_empty()
            && !repair.new_path.is_empty()
            && repair.repaired_hash.len() == 64
            && repair
                .repaired_hash
                .chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
    })
}

fn invalid(message: impl Into<String>) -> RoutineError {
    RoutineError::Invalid(message.into())
}

fn validate_schedule(schedule: &Schedule) -> Result<(), RoutineError> {
    match schedule {
        Schedule::Interval { ms } => {
            if *ms <= 0 {
                return Err(invalid("interval ms must be > 0"));
            }
        }
        Schedule::Hourly { minute } => {
            if *minute > 59 {
                return Err(invalid("hourly minute must be 0-59"));
            }
        }
        Schedule::Daily { hour, minute } => {
            if *hour > 23 {
                return Err(invalid("daily hour must be 0-23"));
            }
            if *minute > 59 {
                return Err(invalid("daily minute must be 0-59"));
            }
        }
        Schedule::Weekly {
            day_of_week,
            hour,
            minute,
        } => {
            if *day_of_week > 6 {
                return Err(invalid("weekly dayOfWeek must be 0-6"));
            }
            if *hour > 23 {
                return Err(invalid("weekly hour must be 0-23"));
            }
            if *minute > 59 {
                return Err(invalid("weekly minute must be 0-59"));
            }
        }
        Schedule::Cron { expr } => {
            super::cron::CronExpression::parse(expr)?;
        }
        Schedule::Once { run_at } => {
            if run_at.trim().is_empty() || parse_instant(run_at).is_none() {
                return Err(invalid("once runAt must be an ISO timestamp"));
            }
        }
        Schedule::Events => {}
    }
    Ok(())
}

pub fn define_routine_job(def: RoutineJobDef) -> Result<RoutineJob, RoutineError> {
    let name = def.name;
    if !is_valid_routine_name(&name) {
        return Err(invalid(format!("invalid name: {name}")));
    }
    let schedule = def.schedule.ok_or_else(|| invalid("missing schedule"))?;
    validate_schedule(&schedule)?;
    let no_agent = def.no_agent;
    let script = def.script.unwrap_or_default().trim().to_owned();
    let prompt = def.prompt.trim().to_owned();
    let profile = def.profile.unwrap_or_default().trim().to_owned();
    if !profile.is_empty() && !crate::config::model_profiles::is_valid_model_profile_id(&profile) {
        return Err(invalid(format!("invalid model profile: {profile}")));
    }
    let mut notifications = def.notifications;
    if let Some(notifications) = &mut notifications {
        validate_notifications(notifications).map_err(invalid)?;
        if matches!(schedule, Schedule::Once { .. })
            || no_agent
            || def.message.is_some()
            || def.view.is_some()
            || def.internal
        {
            return Err(invalid(
                "notifications need a recurring, model-driven routine",
            ));
        }
    }
    if let Some(skills) = &def.skills {
        for skill in skills {
            if !is_valid_skill_name(skill) {
                return Err(invalid(format!("invalid skill name: {skill}")));
            }
        }
    }
    let has_skills = def.skills.as_ref().is_some_and(|skills| !skills.is_empty());
    if notifications
        .as_ref()
        .and_then(|value| value.target.as_deref())
        == Some("session")
    {
        if prompt.is_empty() {
            return Err(invalid(
                "a session-target notification needs a nonempty prompt for the bound chat",
            ));
        }
        let mut incompatible = Vec::new();
        if !script.is_empty() {
            incompatible.push("script");
        }
        if has_skills {
            incompatible.push("skills");
        }
        if !profile.is_empty() {
            incompatible.push("profile");
        }
        if !incompatible.is_empty() {
            return Err(invalid(format!(
                "a session-target notification cannot use {}: the bound chat uses its own model and skills",
                incompatible.join(", ")
            )));
        }
    }
    let mut view = def.view;
    if let Some(view) = &view {
        if def.message.is_some() {
            return Err(invalid("message and widget cannot both be set"));
        }
        is_valid_view(view).map_err(|reason| invalid(format!("invalid widget: {reason}")))?;
    }
    if let Some(view) = &mut view {
        view.title = view.title.trim().to_owned();
    }
    if let Some(message) = &def.message {
        if message.trim().is_empty() {
            return Err(invalid("message cannot be empty"));
        }
        if !matches!(schedule, Schedule::Once { .. })
            || !prompt.is_empty()
            || !script.is_empty()
            || no_agent
            || has_skills
            || def.internal
        {
            return Err(invalid(
                "message requires a one-shot routine with no prompt, script, or skills",
            ));
        }
    }
    if view.is_some()
        && (!matches!(schedule, Schedule::Once { .. })
            || !prompt.is_empty()
            || !script.is_empty()
            || no_agent
            || has_skills
            || def.internal)
    {
        return Err(invalid(
            "widget requires a one-shot routine with no prompt, script, or skills",
        ));
    }
    let context = def.context.unwrap_or_default().trim().to_owned();
    if !context.is_empty() {
        if def.message.is_none() && view.is_none() {
            return Err(invalid("context requires a one-shot message"));
        }
        if context.chars().count() > 2000 {
            return Err(invalid("context is too long"));
        }
    }
    if no_agent && script.is_empty() {
        return Err(invalid("noAgent requires a script"));
    }
    if !def.internal
        && def.message.is_none()
        && view.is_none()
        && !no_agent
        && prompt.is_empty()
        && script.is_empty()
        && !has_skills
    {
        return Err(invalid("prompt cannot be empty"));
    }
    let session_raw = def.session_id.unwrap_or_default().trim().to_owned();
    if !session_raw.is_empty() && !is_valid_session_id(&session_raw) {
        return Err(invalid(format!("invalid session id: {session_raw}")));
    }
    let title = def
        .title
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let state_max_entries = def
        .state_max_entries
        .filter(|value| *value > 0)
        .map(|value| value.min(super::state::ABSOLUTE_MAX_ENTRIES));
    Ok(RoutineJob {
        name,
        title,
        schedule,
        prompt,
        message: def.message,
        view,
        context: (!context.is_empty()).then_some(context),
        skills: def.skills,
        script: (!script.is_empty()).then_some(script),
        no_agent: no_agent.then_some(true),
        notifications,
        state_max_entries,
        internal: def.internal.then_some(true),
        session_id: (!session_raw.is_empty() && !def.internal).then_some(session_raw),
        profile: (!profile.is_empty()).then_some(profile),
        paused: def.paused,
        system: def.system.then_some(true),
        path_repairs: def.path_repairs,
        created_at: def.created_at.unwrap_or_default(),
        updated_at: def.updated_at.unwrap_or_default(),
    })
}

pub fn job_def_from_job(job: &RoutineJob) -> RoutineJobDef {
    RoutineJobDef {
        name: job.name.clone(),
        title: job.title.clone(),
        schedule: Some(job.schedule.clone()),
        prompt: job.prompt.clone(),
        message: job.message.clone(),
        view: job.view.clone(),
        context: job.context.clone(),
        skills: job.skills.clone(),
        script: job.script.clone(),
        no_agent: job.no_agent == Some(true),
        notifications: job.notifications.clone(),
        state_max_entries: job.state_max_entries,
        internal: job.internal == Some(true),
        session_id: job.session_id.clone(),
        profile: job.profile.clone(),
        paused: job.paused,
        system: job.system == Some(true),
        path_repairs: job.path_repairs.clone(),
        created_at: Some(job.created_at.clone()),
        updated_at: Some(job.updated_at.clone()),
    }
}
