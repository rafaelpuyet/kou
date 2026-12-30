//! kou daemon: gateway, agent runtime, routines and stores. Headless by design; the terminal
//! only administers it.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use kou::app::{
    ComposeOptions, GatewayStop, RoutineStop, StopDeps, ToolsStop, bootstrap_app_with,
    compose_http, create_stop_handler, lifecycle::exit_requested, start_curator,
};
use kou::config::{Config, load_config, resolve_timezone};
use kou::gateway::call::CallPipeline;
use kou::gateway::devices::DeviceStore;
use kou::gateway::devices::StoreTokens;
use kou::gateway::event_store::EventStore;
use kou::gateway::{CallRegistry, PushDevices, PushPairing, TicketStore, TurnRunner, build_router};
use kou::routine::load_routine_jobs;
use kou::session::SessionStore;
use kou::storage::open_db;
use kou::tools::browser::SWEEP_MS;
use rand::Rng;
use serde_json::Value;

/// The port the deployed clients already look for on the local network.
const DEFAULT_PORT: u16 = 8788;
const DEFAULT_HOST: &str = "0.0.0.0";
/// A turn that runs a tool that starts another turn nests deeply; an overflow ends the process.
const WORKER_STACK_BYTES: usize = 8 * 1024 * 1024;

fn main() {
    if let Err(error) = run() {
        eprintln!("kou: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(windows)]
    if args.first().map(String::as_str) == Some(kou::tools::computer::LOAN_COMMAND) {
        std::process::exit(kou::tools::computer::lend_clipboard(
            std::io::BufReader::new(std::io::stdin()),
            std::io::stdout(),
        ));
    }
    let cwd = std::env::current_dir()?;
    kou::util::env::load_dotenv(&cwd);
    for provider in kou::util::env::take_keyed_providers_from_env() {
        let _ = kou::llm::keyed_providers::set_keyed_provider(
            kou::llm::keyed_providers::KeyedProviderInput {
                provider: provider.provider,
                label: provider.label,
                api: Some(provider.api),
                base_url: provider.base_url,
                api_key: Some(provider.api_key),
            },
        );
    }
    match kou::cli::run(&args, &cwd)? {
        kou::cli::CliOutcome::Serve => run_server(&cwd),
        kou::cli::CliOutcome::Print(text) => {
            println!("{text}");
            Ok(())
        }
    }
}

fn run_server(cwd: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let config = load_config(cwd)?;
    let configured_data = Path::new(&config.data_dir);
    let data_log_dir = if configured_data.is_absolute() {
        configured_data.to_path_buf()
    } else {
        cwd.join(configured_data)
    };
    kou::util::logger::init(&data_log_dir);
    let timezone = resolve_timezone(&config.timezone);
    kou::util::timezone::set_timezone(&timezone);
    if !timezone.is_empty() {
        // SAFETY: set once, before any thread reads local time.
        unsafe { std::env::set_var("TZ", &timezone) };
    }
    let port = gateway_port(&config).unwrap_or(DEFAULT_PORT);
    let host = gateway_host(&config).unwrap_or_else(|| DEFAULT_HOST.to_owned());

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .thread_stack_size(WORKER_STACK_BYTES)
        .enable_all()
        .build()?;
    runtime.block_on(async move { serve(config, cwd.to_path_buf(), host, port).await })
}

async fn serve(
    config: Config,
    cwd: PathBuf,
    host: String,
    port: u16,
) -> Result<(), Box<dyn std::error::Error>> {
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let provisioning_enabled = !env.contains_key("NODE_TEST_CONTEXT");
    if provisioning_enabled && let Ok(early_data) = kou::config::ensure_data_dirs(&config, &cwd) {
        kou::gateway::live::provision_memory_models(&early_data, &cwd, &config);
        kou::gateway::live::provision_voice_models(&early_data, &cwd);
    }
    let base = Arc::new(
        bootstrap_app_with(&cwd, config.clone(), &env)
            .map_err(|error| format!("bootstrap: {error}"))?,
    );
    let data_dir = base.data_dir.clone();
    base.telemetry.start();
    let composed = Arc::new(
        compose_http(base.clone(), ComposeOptions::default())
            .await
            .map_err(|error| format!("compose: {error}"))?,
    );
    kou::gateway::server::install_computer_controller(composed.computer.clone());

    let db = open_db(&data_dir).map_err(|error| error.to_string())?;
    let devices = Arc::new(DeviceStore::open(db));
    let events = Arc::new(
        EventStore::open(&data_dir.join("push").join("queue.json")).map_err(|e| e.to_string())?,
    );
    let resumable_turns = kou::session::active_turn_ids(&data_dir);
    let _ = events.close_restarted_turns(&resumable_turns);
    let sessions_db = open_db(&data_dir).map_err(|e| e.to_string())?;
    let sessions = Arc::new(SessionStore::open(sessions_db));
    sessions.ensure_sessions().map_err(|e| e.to_string())?;

    let host_token = new_host_token();
    write_host_token(&data_dir, &host_token)?;
    let instance_id = load_or_create_instance_id(&data_dir)?;
    let instance_name = read_instance_name(&data_dir);
    let model_profiles: Vec<String> = config.model_profiles.keys().cloned().collect();
    let setup_service =
        kou::gateway::setup::build_setup_service(data_dir.clone(), cwd.clone(), sessions.clone());
    let turn_runner: Arc<dyn TurnRunner> = composed.turn_runner();
    let google = composed.google.clone();
    let call_pipeline: Arc<dyn CallPipeline> = Arc::new(composed.call_pipeline(data_dir.clone()));

    let state = Arc::new(kou::gateway::GatewayState {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        min_android_version_code: 1055,
        instance_id: instance_id.clone(),
        instance_name,
        devices: Arc::new(StoreTokens(devices.clone())),
        tickets: TicketStore::default(),
        host_admin_token: Some(host_token),
        pairing: Some(Arc::new(PushPairing::new(
            devices.clone(),
            instance_id,
            String::new(),
        ))),
        device_admin: Some(Arc::new(PushDevices::new(devices.clone()))),
        events: Some(events.clone()),
        sessions: Some(sessions),
        model_profiles,
        turn_runner: Some(turn_runner),
        data_dir: Some(data_dir.clone()),
        cwd: Some(cwd.clone()),
        google: Some(google),
        setup: Some(setup_service),
        call_pipeline,
        calls: Arc::new(CallRegistry::new()),
    });
    composed.bind_gateway(&state);
    // Recovery can deliver notices, write files or run a scheduled job before a client connects:
    // the updated installation is committed before any of those effects.
    kou::update::mark_update_healthy(&data_dir, kou::update::PRODUCT_VERSION);
    if let Some(sessions) = &state.sessions {
        kou::trash::start_trash(sessions.clone());
    }
    composed.resume_reviews();
    composed.restore_calls().await;
    kou::gateway::call::routes::configure_invites(&state);
    kou::gateway::push::voice_uploads::resume_voice_uploads(&state);
    kou::gateway::turn_resume::resume_active_turns(&state);
    if let Some(pairing) = state.pairing.clone() {
        let initial = pairing
            .current_pair_code()
            .or_else(|| pairing.announce_pairing());
        if let Some(code) = initial {
            println!(
                "Pair phone (one use, 10 minutes): enter your server address and code {}.",
                code.code
            );
            tokio::spawn(async move {
                let mut expires_at = code.expires_at;
                loop {
                    let wait = (expires_at - kou::gateway::devices::now_ms()).max(0) as u64 + 50;
                    tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
                    let Some(next) = pairing.announce_pairing() else {
                        break;
                    };
                    expires_at = next.expires_at;
                }
            });
        }
    }
    let _ = kou::gateway::update_routes::install_update_service_for_state(&state);
    composed.start_subagents();
    let app = build_router(state.clone());

    let raw_config = Value::Object(base.config.raw_extras.clone());
    let curator = start_curator(&raw_config, &composed.skills_dirs);
    if let Err(error) = kou::routine::ensure_internal_routine_jobs(&data_dir) {
        kou::log_warn!("[routines] {error}");
    }
    if let Err(error) = load_routine_jobs(&data_dir) {
        kou::log_warn!("[routines] {error}");
    }
    composed.models.health.start();
    tokio::spawn(kou::gateway::pairing::cleanup_pair_attempts(
        devices.clone(),
    ));
    let browser_tabs = composed.browser.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(SWEEP_MS)).await;
            browser_tabs.sweep().await;
        }
    });
    composed.start_routines();
    let settings_watch = composed.start_settings_watch();

    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    let local = listener.local_addr()?;
    kou::log_info!(
        "[kou] ready on http://{local} [data={}]",
        data_dir.display()
    );

    let serve_result = tokio::select! {
        result = axum::serve(listener, app) => result.map(|()| 0),
        code = exit_requested() => Ok(code),
    };

    kou::log_info!("[kou] stopping");
    let base_stop = base.clone();
    let mut deps = StopDeps::new(Arc::new(move || base_stop.release_instance_lock()));
    let telemetry = base.telemetry.clone();
    deps.telemetry_stop = Arc::new(move || telemetry.stop());
    let health = composed.models.health.clone();
    deps.health_stop = Some(Arc::new(move || health.stop()));
    let routine_service = composed.clone();
    deps.routine = Some(RoutineStop {
        stop: Arc::new(move || routine_service.stop_routines()),
        drain: Arc::new({
            let routine_service = composed.clone();
            move || {
                let service = routine_service.clone();
                Box::pin(async move { service.drain_routines().await })
            }
        }),
    });
    deps.mcp_stop = Some(Arc::new({
        let composed = composed.clone();
        move || composed.stop_mcp_reload()
    }));
    deps.subagents = Some(kou::app::SubagentStop {
        abort: Arc::new({
            let composed = composed.clone();
            move || composed.abort_subagents()
        }),
        drain: Arc::new({
            let composed = composed.clone();
            move || {
                let composed = composed.clone();
                Box::pin(async move { composed.drain_subagents().await })
            }
        }),
    });
    deps.gateway = Some(GatewayStop {
        close: Arc::new({
            let state = state.clone();
            move || state.push_runtime().turns().close()
        }),
        abort_in_progress: Arc::new({
            let state = state.clone();
            move || state.push_runtime().turns().abort_in_progress()
        }),
        drain: Arc::new({
            let state = state.clone();
            move || {
                let state = state.clone();
                Box::pin(async move {
                    while state.push_runtime().turns().any_busy() {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
            }
        }),
    });
    deps.curator_stop = Some(Arc::new(move || curator.stop()));
    let processes = composed.processes.clone();
    let browser = composed.browser.clone();
    deps.tools = Some(ToolsStop {
        processes: Arc::new(move || {
            let processes = processes.clone();
            let browser = browser.clone();
            Box::pin(async move {
                for info in processes.list() {
                    if info.running {
                        let _ = processes.kill(&info.session_id).await;
                    }
                }
                browser.close().await;
            })
        }),
        browser: Arc::new(|| Box::pin(async {})),
        mcp: Arc::new({
            let composed = composed.clone();
            move || {
                let composed = composed.clone();
                Box::pin(async move { composed.close_mcp().await })
            }
        }),
    });
    deps.review_queue_drain = Some(Arc::new({
        let composed = composed.clone();
        move || {
            let composed = composed.clone();
            Box::pin(async move { composed.drain_reviews().await })
        }
    }));
    let stop = create_stop_handler(deps);
    stop.stop().await;
    settings_watch.shutdown().await;
    let _ = std::fs::remove_file(kou::gateway::devices::host_admin_token_path(&data_dir));
    std::process::exit(serve_result?);
}

fn gateway_port(config: &Config) -> Option<u16> {
    config
        .raw_extras
        .get("gateway")
        .and_then(|gateway| gateway.get("push"))
        .and_then(|push| push.get("port"))
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port > 0)
}

fn gateway_host(config: &Config) -> Option<String> {
    config
        .raw_extras
        .get("gateway")
        .and_then(|gateway| gateway.get("push"))
        .and_then(|push| push.get("host"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .map(str::to_owned)
}

fn new_host_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn write_host_token(data_dir: &Path, token: &str) -> Result<(), Box<dyn std::error::Error>> {
    let path = kou::gateway::devices::host_admin_token_path(data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, format!("{token}\n"))?;
    restrict_to_owner(&path)?;
    Ok(())
}

fn restrict_to_owner(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn load_or_create_instance_id(data_dir: &Path) -> Result<String, Box<dyn std::error::Error>> {
    let path = data_dir.join("push").join("instance.json");
    if let Ok(raw) = std::fs::read_to_string(&path)
        && let Ok(value) = serde_json::from_str::<Value>(&raw)
        && let Some(id) = value
            .get("instanceId")
            .and_then(Value::as_str)
            .map(str::trim)
        && !id.is_empty()
    {
        return Ok(id.to_owned());
    }
    let mut bytes = [0u8; 16];
    rand::rng().fill(&mut bytes);
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let id = format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    );
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    kou::atomic::write_atomic(&path, &format!("{{\n  \"instanceId\": \"{id}\"\n}}"))?;
    Ok(id)
}

fn read_instance_name(data_dir: &Path) -> Option<String> {
    std::fs::read_to_string(data_dir.join("push").join("instance-name.txt"))
        .ok()
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
}
