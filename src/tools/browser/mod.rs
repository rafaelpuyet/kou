//! Browser automation: one `browser` tool backed by a persistent profile and one tab per run,
//! or a CDP endpoint, plus the handoff hub for person-facing takeover.
//!
//! The real backend drives Chrome over CDP through `chromiumoxide`; session logic and tests use
//! the `backend` traits. No detection-hardening bundle is bundled here: the backend applies the
//! launch flags, user agent, client hints and persistent profile, so residual anti-detection
//! coverage is lower than a patched browser build.
//!
//! Gateway wiring (left to the gateway owner):
//! 1. Hold `Arc<BrowserHandoffHub>` beside the push runtime and call `set_publisher` with an
//!    implementation that enqueues the `handoff` / `handoff-done` events.
//! 2. In the authenticated `/browser/live` WebSocket handler, wrap the upgraded socket with
//!    `browser::axum_socket(socket)` and await `hub.accept(viewer, id)` for the request id.
//! 3. Build `BrowserTool::new(data_dir, Arc::new(BrowserSession::new()))`, then attach the run
//!    key, chat session id, answer model and handoff hub with the builder methods.
mod chromium;
mod chromium_actions;
mod chromium_control;
mod chromium_input;
mod chromium_nav;
mod chromium_page;
mod chromium_scroll;
mod session_act;
mod session_find;
mod session_lifecycle;
mod session_pages;
mod session_persist;
mod session_read;
mod session_state;
mod session_tabs;
mod tool;
mod tool_actions;
mod tool_parse;
mod tool_schema;

pub mod backend;
pub mod find_script;
pub mod handoff;
mod handoff_accept;
mod handoff_ids;
mod handoff_view;
pub mod launch;
mod launch_resolve;
pub mod market;
pub mod redaction;
pub mod search;
mod search_page;
pub mod session;
pub mod session_protection;

pub use find_script::FIND_SCRIPT;
pub use handoff::{
    AbortController, AbortSignal, BrowserHandoffHub, BrowserHandoffPublisher,
    HANDOFF_CONNECT_TIMEOUT_MS, HANDOFF_MAX_WORDS, HandoffCloseStatus, HandoffOutcome,
    handoff_word_count,
};
pub use handoff_view::{HandoffSocket, axum_socket};
pub use launch::{
    BrowserKind, BrowserLaunchOptions, ResolvedBrowser, UserAgentMetadata, browser_launch_args,
    browser_launch_options, browser_user_agent, browser_user_agent_metadata, chrome_user_agent,
};
pub use launch_resolve::{free_port, resolve_browser_executable, stop_process_tree, wait_for_cdp};
pub use market::{Market, SystemInfo, parse_market, search_market, system_market};
pub use redaction::{MASKED, contains_secret, redact_secrets, secret_variants};
pub use search::{
    DecodedHref, EngineId, SearchAttempt, SearchBlock, SearchMode, SearchOptions, SearchOutcome,
    SearchResult, blocked_from, decode_result_href, engine_order, search_url,
};
pub use search_page::search_in_page;
pub use session::BrowserSession;
pub use session_act::ActOutcome;
pub use session_protection::{FieldType, FilledValue, ProtectedField};
pub use session_read::{EvalResult, ReadResult, ScreenshotBytes};
pub use session_state::{ConnectFn, SessionDeps};
pub use session_tabs::{CloseOutcome, ListedTab, NavigateResult, OpenResult, TabMeta};
pub use tool::{AnswerModel, BrowserTool};
pub use tool_parse::parse_input;
pub use tool_schema::{ANSWER_RULES, BrowserAction, ParsedInput, TabsOp, parse_answer};
pub use types::{
    ActStep, ActStepResult, ActVerb, Coords, DEFAULT_TIMEOUT_MS, DORMANT_PAGE_MS, DialogAction,
    DialogResult, FIRST_OPEN_TIMEOUT_MS, FindResult, FoundRef, IDLE_PAGE_MS, MAIN_RUN,
    MAX_ACT_STEPS, MAX_EXTRACT_CHARS, MAX_PAGES, MAX_REFS, OPEN_TIMEOUT_MS, RefTarget, SWEEP_MS,
    browser_run_key,
};

mod types;

pub use types::DialogResult as ActDialogResult;
