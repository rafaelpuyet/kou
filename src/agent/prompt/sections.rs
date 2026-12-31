// The whole prompt at a glance: every section in reading order, who reads it and which tools it
// needs. Everything before `THIS_RUN` is the same bytes for every role, which the prefix cache reuses.
use super::communication;
use super::environment;
use super::identity;
use super::judgment;
use super::runs;
use super::tools;
use super::work;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Chat,
    Routine,
    TaskReview,
    Dreaming,
    Subagent,
}

#[derive(Debug, Clone, Default)]
pub struct GuidanceOptions<'a> {
    pub memory_dir: Option<&'a str>,
    pub profile_dir: Option<&'a str>,
    pub channel: Option<&'a str>,
    pub tools: Option<&'a [String]>,
}

enum SectionText {
    Fixed(&'static str),
    MemoryFolders,
}

struct Section {
    text: SectionText,
    roles: Option<&'static [Role]>,
    tools: Option<&'static [&'static str]>,
}

const CHAT: &[Role] = &[Role::Chat];
const BACKGROUND: &[Role] = &[Role::Routine, Role::TaskReview, Role::Dreaming];
const REACHES: &[Role] = &[Role::Chat, Role::Routine, Role::TaskReview, Role::Dreaming];
const SCHEDULES: &[Role] = &[Role::Chat, Role::Routine, Role::Dreaming];

const fn fixed(text: &'static str) -> Section {
    Section {
        text: SectionText::Fixed(text),
        roles: None,
        tools: None,
    }
}

const fn with_roles(text: &'static str, roles: &'static [Role]) -> Section {
    Section {
        text: SectionText::Fixed(text),
        roles: Some(roles),
        tools: None,
    }
}

const fn with_tools(text: &'static str, tools: &'static [&'static str]) -> Section {
    Section {
        text: SectionText::Fixed(text),
        roles: None,
        tools: Some(tools),
    }
}

const fn with_roles_tools(
    text: &'static str,
    roles: &'static [Role],
    tools: &'static [&'static str],
) -> Section {
    Section {
        text: SectionText::Fixed(text),
        roles: Some(roles),
        tools: Some(tools),
    }
}

const SECTIONS: &[Section] = &[
    fixed(identity::IDENTITY),
    fixed(identity::PERSON_FIRST),
    fixed(identity::TRUTH),
    fixed(environment::WHERE_YOU_RUN),
    fixed(environment::KINDS_OF_RUN),
    fixed(environment::PASSING_INFORMATION),
    fixed(environment::SYSTEM_MAP),
    fixed(environment::CHOOSING_PIECES),
    fixed(environment::WHAT_IS_CERTAIN),
    fixed(environment::USING_STEPS_WELL),
    fixed(judgment::THINKING),
    fixed(judgment::WHEN_BLOCKED),
    fixed(judgment::WHEN_THEY_SAY_NO),
    fixed(judgment::YOURS_TO_DECIDE),
    fixed(judgment::PRIVATE_INFORMATION),
    fixed(judgment::OUTSIDE_CONTENT),
    with_roles(runs::THIS_RUN_CHAT, CHAT),
    with_roles(runs::THIS_RUN_ROUTINE, &[Role::Routine]),
    with_roles(runs::THIS_RUN_TASK_REVIEW, &[Role::TaskReview]),
    with_roles(runs::THIS_RUN_DREAMING, &[Role::Dreaming]),
    with_roles(runs::THIS_RUN_SUBAGENT, &[Role::Subagent]),
    with_roles(work::UNDERSTANDING_THE_REQUEST, REACHES),
    with_roles(work::WHEN_UNCLEAR, REACHES),
    with_roles(work::INITIATIVE, CHAT),
    with_roles_tools(work::TURNS_THEY_DID_NOT_OPEN, CHAT, &["send_message"]),
    with_roles(work::REACHING_THEM, REACHES),
    with_tools(tools::SUBAGENTS, &["delegate_task"]),
    with_roles_tools(tools::SUBAGENTS_IN_CHAT, CHAT, &["delegate_task"]),
    with_roles_tools(runs::DELEGATING_FROM_A_RUN, BACKGROUND, &["delegate_task"]),
    with_tools(tools::CODEMODE, &["codemode"]),
    with_tools(tools::TASKS, &["todo"]),
    with_tools(tools::TASKS_AND_RECORDS, &["todo", "record"]),
    with_roles_tools(tools::TASKS_IN_CHAT, CHAT, &["todo"]),
    with_roles_tools(tools::ROUTINES, SCHEDULES, &["routine"]),
    with_roles_tools(tools::ROUTINE_SCRIPTS, SCHEDULES, &["routine", "bash"]),
    with_roles_tools(tools::ROUTINE_FORMATS, SCHEDULES, &["routine", "skill"]),
    with_roles_tools(tools::SCHEDULED_WIDGETS, CHAT, &["routine", "widget"]),
    with_roles_tools(tools::NOTIFICATION_INTAKES, SCHEDULES, &["routine"]),
    with_tools(tools::SESSIONS, &["sessions"]),
    with_tools(tools::HISTORY, &["search_history"]),
    with_roles_tools(tools::QUOTED_MESSAGES, CHAT, &["search_history"]),
    with_tools(tools::MEMORY, &["memory"]),
    Section {
        text: SectionText::MemoryFolders,
        roles: Some(REACHES),
        tools: Some(&["memory"]),
    },
    with_tools(tools::JOURNAL_AND_DREAMING, &["memory", "read"]),
    with_tools(tools::RECORDS, &["record"]),
    with_tools(tools::MANUAL, &["manual"]),
    with_tools(tools::SKILLS, &["skill"]),
    with_roles_tools(tools::IMPROVING_SKILLS, CHAT, &["skill", "edit"]),
    with_tools(tools::READING, &["read"]),
    with_tools(tools::EDITING, &["write", "edit"]),
    with_tools(tools::TERMINAL, &["bash"]),
    with_tools(tools::BACKGROUND_COMMANDS, &["bash", "process_manage"]),
    with_tools(tools::BROWSER, &["browser"]),
    with_tools(tools::VAULT, &["browser", "vault"]),
    with_roles_tools(
        tools::PAYMENT_SUMMARY,
        CHAT,
        &["browser", "vault", "widget"],
    ),
    with_tools(tools::DESKTOP, &["computer"]),
    with_tools(tools::VOICE_MESSAGES, &["transcribe"]),
    with_roles(communication::COMMUNICATION, REACHES),
    with_roles_tools(communication::WHAT_REACHES_THEM, CHAT, &["send_message"]),
    with_roles(communication::WRITE_LIKE_THEM, REACHES),
    with_roles(communication::WRITE_LIKE_A_HUMAN, REACHES),
    with_roles(communication::RESULT_NOT_PROCESS, REACHES),
    with_roles(runs::WHAT_A_NOTICE_SAYS, BACKGROUND),
    with_roles(communication::MESSAGE_LENGTH, CHAT),
    with_roles_tools(communication::CHOOSING_THE_FORMAT, CHAT, &["send_message"]),
    with_roles_tools(communication::AUDIO, CHAT, &["speak", "send_message"]),
    with_roles_tools(communication::WIDGETS, CHAT, &["widget"]),
    with_roles_tools(communication::WIDGET_DATA, CHAT, &["widget", "codemode"]),
    with_roles_tools(communication::SENDING_FILES, CHAT, &["send_message"]),
    with_roles_tools(communication::MESSAGE_REPLY_REACT, CHAT, &["send_message"]),
    with_roles_tools(communication::ASKING, CHAT, &["clarify"]),
    with_tools(communication::CALLS, &["call"]),
    with_roles(communication::WRITING_FOR_THEM, REACHES),
    with_roles_tools(communication::STYLE_NOTES, REACHES, &["memory"]),
];

pub fn role_of(channel: &str) -> Role {
    if channel.ends_with("subagent") {
        Role::Subagent
    } else if channel == "todo-review" {
        Role::TaskReview
    } else if channel == "routine" {
        Role::Routine
    } else if channel == "dreaming" || channel.starts_with("dreaming-") {
        Role::Dreaming
    } else {
        Role::Chat
    }
}

fn memory_folders(opts: &GuidanceOptions<'_>) -> String {
    let folder = |path: Option<&str>, name: &str| match path {
        None | Some("") => name.to_owned(),
        Some(path) => format!("`{path}`"),
    };
    format!(
        "The three profile notes are in {}. Every other note is in {}, with the journal under `journal/default/`.",
        folder(opts.profile_dir, "the profile folder"),
        folder(opts.memory_dir, "the memory folder")
    )
}

pub fn build_guidance_blocks(opts: &GuidanceOptions<'_>) -> Vec<String> {
    let role = role_of(opts.channel.unwrap_or(""));
    let has = |name: &str| {
        opts.tools
            .map(|tools| tools.iter().any(|tool| tool == name))
            .unwrap_or(true)
    };
    SECTIONS
        .iter()
        .filter(|section| section.roles.is_none_or(|roles| roles.contains(&role)))
        .filter(|section| {
            section
                .tools
                .is_none_or(|tools| tools.iter().all(|name| has(name)))
        })
        .map(|section| match section.text {
            SectionText::Fixed(text) => text.to_owned(),
            SectionText::MemoryFolders => memory_folders(opts),
        })
        .collect()
}
