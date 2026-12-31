// Computer actions, PNG capture, key mapping, background processes and their gate.
use kou::tools::computer::{
    ComputerBackend, ComputerController, ComputerTool, MAX_SCROLL_NOTCHES, MouseButton,
    ScreenCapture, crc32, encode_png_bgra, parse_input, parse_key_combo,
};
use kou::tools::process::{ProcessManageTool, ProcessRegistry, SpawnOptions};
use kou::tools::{ActionRule, Policy, PolicyOptions, Tool, ToolError, ToolRegistry, ToolRule};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
struct FakeBackend {
    platform: String,
    available: bool,
    screen: Mutex<(usize, usize)>,
    cursor: Mutex<(i32, i32)>,
    pixels: Mutex<Option<Vec<u8>>>,
    fail_move: AtomicBool,
    events: Mutex<Vec<Value>>,
}
impl FakeBackend {
    fn new() -> Arc<Self> {
        Self::with("win32", true)
    }
    fn with(platform: &str, available: bool) -> Arc<Self> {
        Arc::new(Self {
            platform: platform.to_owned(),
            available,
            screen: Mutex::new((100, 50)),
            cursor: Mutex::new((10, 20)),
            pixels: Mutex::new(None),
            fail_move: AtomicBool::new(false),
            events: Mutex::new(Vec::new()),
        })
    }
    fn events(&self) -> Vec<Value> {
        self.events.lock().unwrap().clone()
    }
    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
    fn push(&self, event: Value) {
        self.events.lock().unwrap().push(event);
    }
    fn without_capture(&self) -> Vec<Value> {
        self.events()
            .into_iter()
            .filter(|event| event["type"] != "capture")
            .collect()
    }
    fn kinds(&self) -> Vec<String> {
        self.without_capture()
            .iter()
            .map(|event| event["type"].as_str().unwrap().to_owned())
            .collect()
    }
}
impl ComputerBackend for FakeBackend {
    fn platform(&self) -> &str {
        &self.platform
    }
    fn available(&self) -> bool {
        self.available
    }
    fn screen_size(&self) -> Result<(i32, i32), String> {
        let screen = *self.screen.lock().unwrap();
        Ok((screen.0 as i32, screen.1 as i32))
    }
    fn cursor_position(&self) -> Result<(i32, i32), String> {
        Ok(*self.cursor.lock().unwrap())
    }
    fn move_to(&self, x: i32, y: i32) -> Result<(), String> {
        if self.fail_move.load(Ordering::SeqCst) {
            return Err("move failed".to_owned());
        }
        self.push(json!({"type": "move", "x": x, "y": y}));
        Ok(())
    }
    fn button(&self, button: MouseButton, down: bool) -> Result<(), String> {
        self.push(json!({"type": "button", "button": button.as_str(), "down": down}));
        Ok(())
    }
    fn wheel(&self, delta_x: i32, delta_y: i32) -> Result<(), String> {
        self.push(json!({"type": "wheel", "deltaX": delta_x, "deltaY": delta_y}));
        Ok(())
    }
    fn key(&self, vk: u16, down: bool, extended: bool) -> Result<(), String> {
        self.push(json!({"type": "key", "vk": vk, "down": down, "extended": extended}));
        Ok(())
    }
    fn unicode(&self, code_unit: u16, down: bool) -> Result<(), String> {
        self.push(json!({"type": "unicode", "codeUnit": code_unit, "down": down}));
        Ok(())
    }
    fn text(&self, text: &str) -> Result<(), String> {
        for unit in text.encode_utf16() {
            let code_unit = if unit == 0x0a { 0x0d } else { unit };
            self.push(json!({"type": "unicode", "codeUnit": code_unit, "down": true}));
            self.push(json!({"type": "unicode", "codeUnit": code_unit, "down": false}));
        }
        Ok(())
    }
    fn capture_screen(&self) -> Result<ScreenCapture, String> {
        self.push(json!({"type": "capture"}));
        let screen = *self.screen.lock().unwrap();
        let bgra = self
            .pixels
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(|| vec![255; screen.0 * screen.1 * 4]);
        Ok(ScreenCapture {
            width: screen.0,
            height: screen.1,
            bgra,
        })
    }
    fn foreground_window(&self) -> Option<u64> {
        Some(7)
    }
    fn focus_window(&self, handle: u64) -> bool {
        handle == 7
    }
}
fn tool_for(fake: Arc<FakeBackend>, dir: &std::path::Path, vision: Option<bool>) -> ComputerTool {
    let backend: Arc<dyn ComputerBackend> = fake;
    let controller = Arc::new(ComputerController::new(backend));
    ComputerTool::with_controller(controller, dir.to_path_buf(), vision)
}
async fn run(tool: &ComputerTool, actions: Value) -> Result<Value, String> {
    tool.run(json!({"actions": actions}))
        .await
        .map_err(|error| error.to_string())
        .map(|output| serde_json::from_str(&output.content).unwrap())
}
fn policy(rules: BTreeMap<String, ToolRule>) -> Policy {
    Policy::new(PolicyOptions {
        tool_rules: rules,
        ..PolicyOptions::default()
    })
}

#[test]
fn png_encodes_bgra_as_rgb() {
    let bgra = [
        0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255,
    ];
    let png = encode_png_bgra(2, 2, &bgra).unwrap();
    assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
    assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
    let image = image::load_from_memory(&png).unwrap().to_rgb8();
    assert_eq!((image.width(), image.height()), (2, 2));
    assert_eq!(image.get_pixel(0, 0).0, [255, 0, 0]);
    assert_eq!(image.get_pixel(1, 0).0, [0, 255, 0]);
    assert_eq!(image.get_pixel(0, 1).0, [0, 0, 255]);
    assert_eq!(image.get_pixel(1, 1).0, [255, 255, 255]);
    assert_eq!(
        encode_png_bgra(0, 2, &bgra).unwrap_err(),
        "invalid image dimensions"
    );
    assert_eq!(
        encode_png_bgra(2, 2, &bgra[..15]).unwrap_err(),
        "pixel buffer too small"
    );
}

#[test]
fn key_combos_map_modifiers_named_keys_and_symbols() {
    let combo = parse_key_combo("ctrl+shift+s").unwrap();
    assert_eq!(
        combo.modifiers.iter().map(|key| key.vk).collect::<Vec<_>>(),
        [0x11, 0x10]
    );
    assert_eq!(combo.key.unwrap().vk, 0x53);
    let shifted = parse_key_combo("!").unwrap();
    assert_eq!(
        shifted
            .modifiers
            .iter()
            .map(|key| key.vk)
            .collect::<Vec<_>>(),
        [0x10]
    );
    assert_eq!(shifted.key.unwrap().vk, 0x31);
    let win = parse_key_combo("WIN").unwrap();
    assert!(win.key.is_none() && win.modifiers[0].extended);
    assert_eq!(
        parse_key_combo("ctrl+control+shift+!")
            .unwrap()
            .modifiers
            .len(),
        2
    );
    assert_eq!(parse_key_combo("shift+!").unwrap().modifiers.len(), 1);
    assert!(parse_key_combo("up").unwrap().key.unwrap().extended);
    assert_eq!(parse_key_combo("f12").unwrap().key.unwrap().vk, 0x7b);
    assert_eq!(parse_key_combo("7").unwrap().key.unwrap().vk, 0x37);
    assert!(
        parse_key_combo("")
            .unwrap_err()
            .contains("key combo is required")
    );
    assert!(
        parse_key_combo("ctrl++c")
            .unwrap_err()
            .contains("invalid key combo")
    );
    assert!(parse_key_combo("nope").unwrap_err().contains("valid names"));
    assert!(
        parse_key_combo("a+b")
            .unwrap_err()
            .contains("single main key")
    );
}

#[tokio::test]
async fn computer_runs_actions_and_returns_a_png_screenshot() {
    let dir = tempfile::tempdir().unwrap();
    let fake = FakeBackend::new();
    let tool = tool_for(fake.clone(), dir.path(), Some(true));
    let clicked = run(&tool, json!([{"type": "click", "x": 99, "y": 49}]))
        .await
        .unwrap();
    assert_eq!(
        clicked["results"],
        json!([{"type": "click", "x": 99, "y": 49, "button": "left"}])
    );
    assert_eq!(
        fake.without_capture(),
        vec![
            json!({"type": "move", "x": 99, "y": 49}),
            json!({"type": "button", "button": "left", "down": true}),
            json!({"type": "button", "button": "left", "down": false}),
        ]
    );
    assert_eq!(fake.events().last().unwrap()["type"], "capture");
    fake.clear();
    let at_cursor = run(&tool, json!([{"type": "click"}])).await.unwrap();
    let first = &at_cursor["results"][0];
    assert_eq!(
        [first["x"].as_i64(), first["y"].as_i64()],
        [Some(10), Some(20)]
    );
    assert_eq!(fake.kinds(), ["button", "button"]);
    assert!(
        run(&tool, json!([{"type": "click", "x": 5}]))
            .await
            .unwrap_err()
            .contains("requires both x and y")
    );
    assert!(
        run(&tool, json!([{"type": "click", "x": 100, "y": 10}]))
            .await
            .unwrap_err()
            .contains("out of bounds for the primary screen")
    );
    assert!(
        run(&tool, json!([{"type": "move", "x": 1, "y": 50}]))
            .await
            .unwrap_err()
            .contains("out of bounds for the primary screen")
    );
    fake.clear();
    run(
        &tool,
        json!([{"type": "drag", "fromX": 1, "fromY": 2, "toX": 3, "toY": 4, "durationMs": 0}]),
    )
    .await
    .unwrap();
    assert_eq!(fake.kinds(), ["move", "button", "move", "button"]);
    fake.clear();
    let dragged = run(&tool, json!([{"type": "drag", "path": [{"x": 0, "y": 0}, {"x": 10, "y": 0}, {"x": 10, "y": 10}], "durationMs": 0}])).await.unwrap();
    let drag = &dragged["results"][0];
    assert_eq!(
        [
            drag["points"].as_i64(),
            drag["fromX"].as_i64(),
            drag["toY"].as_i64()
        ],
        [Some(3), Some(0), Some(10)]
    );
    assert_eq!(fake.kinds(), ["move", "button", "move", "move", "button"]);
    fake.clear();
    run(&tool, json!([{"type": "scroll", "deltaY": 25}, {"type": "scroll", "x": 5, "y": 6, "deltaY": 0, "deltaX": 1}])).await.unwrap();
    assert_eq!(
        fake.without_capture(),
        vec![
            json!({"type": "wheel", "deltaX": 0, "deltaY": MAX_SCROLL_NOTCHES}),
            json!({"type": "move", "x": 5, "y": 6}),
            json!({"type": "wheel", "deltaX": 1, "deltaY": 0}),
        ]
    );
    fake.clear();
    run(&tool, json!([{"type": "keypress", "keys": ["CTRL", "C"]}]))
        .await
        .unwrap();
    assert_eq!(
        fake.without_capture(),
        vec![
            json!({"type": "key", "vk": 0x11, "down": true, "extended": false}),
            json!({"type": "key", "vk": 0x43, "down": true, "extended": false}),
            json!({"type": "key", "vk": 0x43, "down": false, "extended": false}),
            json!({"type": "key", "vk": 0x11, "down": false, "extended": false}),
        ]
    );
    fake.clear();
    run(
        &tool,
        json!([{"type": "click", "x": 5, "y": 6, "keys": ["SHIFT"]}]),
    )
    .await
    .unwrap();
    assert_eq!(fake.kinds(), ["key", "move", "button", "button", "key"]);
    fake.clear();
    let double = run(&tool, json!([{"type": "double_click", "x": 5, "y": 6}]))
        .await
        .unwrap();
    assert_eq!(double["results"][0]["count"], 2);
    assert_eq!(
        fake.without_capture()
            .iter()
            .filter(|event| event["type"] == "button")
            .count(),
        4
    );
    fake.clear();
    let typed = run(&tool, json!([{"type": "type", "text": "a\n😀"}]))
        .await
        .unwrap();
    assert_eq!(typed["results"][0]["chars"], 4);
    let downs: Vec<u64> = fake
        .without_capture()
        .iter()
        .filter(|event| event["down"] == true)
        .map(|event| event["codeUnit"].as_u64().unwrap())
        .collect();
    assert_eq!(downs, [0x61, 0x0d, 0xd83d, 0xde00]);
    *fake.screen.lock().unwrap() = (2, 2);
    *fake.pixels.lock().unwrap() = Some(vec![
        0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255,
    ]);
    fake.clear();
    let shot = run(
        &tool,
        json!([{"type": "wait", "ms": 0}, {"type": "screenshot"}]),
    )
    .await
    .unwrap();
    assert_eq!(shot["results"][0], json!({"type": "wait", "ms": 0}));
    assert_eq!(shot["results"][1], json!({"type": "screenshot"}));
    assert_eq!(
        fake.events()
            .iter()
            .filter(|event| event["type"] == "capture")
            .count(),
        1
    );
    assert_eq!(
        [shot["width"].as_u64(), shot["height"].as_u64()],
        [Some(2), Some(2)]
    );
    let path = shot["path"].as_str().unwrap();
    let expected_dir = dir.path().join("scratch").join("screenshots");
    assert!(
        path.starts_with(expected_dir.to_string_lossy().as_ref())
            && path.ends_with(".png")
            && path.contains("shot-")
    );
    let saved = std::fs::read(path).unwrap();
    assert_eq!(saved.len() as u64, shot["bytes"].as_u64().unwrap());
    assert_eq!(shot["media"], json!([{"path": path, "mime": "image/png"}]));
    assert!(shot.get("image_base64").is_none());
    assert_eq!(image::load_from_memory(&saved).unwrap().width(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn computer_respects_vision_availability_and_the_busy_lock() {
    let dir = tempfile::tempdir().unwrap();
    let fake = FakeBackend::new();
    let plain = tool_for(fake.clone(), dir.path(), Some(false))
        .run(json!({"actions": [{"type": "move", "x": 1, "y": 1}]}))
        .await
        .unwrap();
    let plain_json: Value = serde_json::from_str(&plain.content).unwrap();
    assert_eq!(plain_json["note"], "model does not support vision");
    assert!(plain_json.get("media").is_none());
    let unknown = tool_for(fake.clone(), dir.path(), None)
        .run(json!({"actions": [{"type": "move", "x": 1, "y": 1}]}))
        .await
        .unwrap();
    let unknown_json: Value = serde_json::from_str(&unknown.content).unwrap();
    assert!(unknown_json["media"].is_array() && unknown_json.get("note").is_none());
    let linux = tool_for(FakeBackend::with("linux", true), dir.path(), Some(true));
    let error = run(&linux, json!([{"type": "move", "x": 1, "y": 1}]))
        .await
        .unwrap_err();
    assert!(
        error.contains("local Windows desktop session")
            && error.contains("Docker, remote or headless")
    );
    let headless = tool_for(FakeBackend::with("win32", false), dir.path(), Some(true));
    assert!(
        run(&headless, json!([{"type": "move", "x": 1, "y": 1}]))
            .await
            .unwrap_err()
            .contains("no interactive desktop or GDI display")
    );
    assert!(parse_input(&json!({"actions": []})).is_err());
    assert!(parse_input(&json!({"actions": vec![json!({"type": "wait", "ms": 0}); 21]})).is_err());
    assert!(parse_input(&json!({"actions": [{"type": "wait", "ms": 10001}]})).is_err());
    assert!(parse_input(&json!({"actions": [{"type": "type", "text": ""}]})).is_err());
    let backend: Arc<dyn ComputerBackend> = fake.clone();
    let controller = Arc::new(ComputerController::new(backend));
    let tool = Arc::new(ComputerTool::with_controller(
        controller.clone(),
        dir.path().to_path_buf(),
        Some(true),
    ));
    let first_tool = tool.clone();
    let first = tokio::spawn(async move {
        first_tool
            .run(json!({"actions": [{"type": "wait", "ms": 150}]}))
            .await
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(controller.is_active());
    let error = tool
        .run(json!({"actions": [{"type": "move", "x": 1, "y": 2}]}))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("computer is busy: another task is controlling the computer"));
    first.await.unwrap().unwrap();
    assert!(!controller.is_active() && !controller.is_busy());
    fake.fail_move.store(true, Ordering::SeqCst);
    let error = tool
        .run(json!({"actions": [{"type": "move", "x": 1, "y": 2}]}))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("move failed") && !controller.is_active() && !controller.is_busy());
    fake.fail_move.store(false, Ordering::SeqCst);
    kou::tools::with_run_scope(kou::tools::RunScope::default(), async {
        assert!(!controller.status().active);
        tool.run(json!({"actions": [{"type": "move", "x": 1, "y": 2}]}))
            .await
            .unwrap();
        assert!(controller.status().active);
    })
    .await;
    assert!(!controller.status().active && controller.is_available());
}

#[tokio::test]
async fn computer_tool_crosses_policy_and_registry() {
    let dir = tempfile::tempdir().unwrap();
    let tool = tool_for(FakeBackend::new(), dir.path(), Some(true));
    assert_eq!(tool.name(), "computer");
    assert_eq!(
        tool.parameters()["properties"]["actions"]["items"]["oneOf"]
            .as_array()
            .unwrap()
            .len(),
        9
    );
    let mut registry = ToolRegistry::new();
    registry.register(Arc::new(tool)).unwrap();
    let allowed = registry
        .run(
            &policy(BTreeMap::new()),
            None,
            "computer",
            json!({"actions": [{"type": "move", "x": 1, "y": 1}]}),
        )
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&allowed.content).unwrap()["results"][0]["type"],
        "move"
    );
    for (rule, needle) in [
        (ActionRule::Deny, "Blocked by policy"),
        (ActionRule::Ask, "No approver was available"),
    ] {
        let mut rules = BTreeMap::new();
        rules.insert("computer".to_owned(), ToolRule::Whole(rule));
        let error = registry
            .run(
                &policy(rules),
                None,
                "computer",
                json!({"actions": [{"type": "move", "x": 1, "y": 1}]}),
            )
            .await
            .unwrap_err();
        let denied = matches!(&error, ToolError::Denied(_));
        assert!(denied && error.to_string().contains(needle));
    }
}
fn shell_command(windows: &str, unix: &str) -> String {
    if cfg!(windows) {
        windows.to_owned()
    } else {
        unix.to_owned()
    }
}
fn echo_command(text: &str) -> String {
    if cfg!(windows) {
        format!("cmd /C echo {text}")
    } else {
        format!("echo {text}")
    }
}
fn long_command() -> String {
    shell_command("[Threading.Thread]::Sleep(15000)", "sleep 15")
}
fn flood_command() -> String {
    if cfg!(windows) {
        "foreach ($i in 1..2200) { [Console]::Out.WriteLine('x' * 100) }".to_owned()
    } else {
        "i=0; while [ $i -lt 2200 ]; do printf '%100s\\n' ''; i=$((i+1)); done".to_owned()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn process_registry_runs_reads_limits_kills_and_cleans_up() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_path_buf();
    let registry = Arc::new(ProcessRegistry::new());
    let info = registry
        .spawn(&echo_command("hola"), SpawnOptions { cwd: cwd.clone() })
        .unwrap();
    assert!(info.session_id.starts_with("proc_") && info.pid.is_some() && info.running);
    let waited = registry.wait(&info.session_id, 15.0).await.unwrap();
    assert!(!waited.timed_out && waited.info.exit_code == Some(0));
    assert_eq!(waited.info.completion_reason.as_deref(), Some("exited"));
    assert!(waited.output.contains("hola"));
    assert!(
        registry
            .poll(&info.session_id)
            .unwrap()
            .output
            .contains("hola")
    );
    assert_eq!(registry.poll(&info.session_id).unwrap().output, "");
    let log = registry.log(&info.session_id, None, Some(1)).unwrap();
    assert_eq!(log.lines.len(), 1);
    assert!(log.total >= 1);
    assert!(
        registry
            .list()
            .iter()
            .any(|entry| entry.session_id == info.session_id)
    );
    assert_eq!(
        registry
            .poll(&info.session_id[..9])
            .unwrap()
            .info
            .session_id,
        info.session_id
    );
    assert!(
        registry
            .poll("proc_missing")
            .unwrap_err()
            .contains("process not found")
    );
    let interactive = registry
        .spawn(
            &shell_command(
                "$line = [Console]::In.ReadLine(); [Console]::Out.WriteLine(\"got:$line\")",
                "read line; echo \"got:$line\"",
            ),
            SpawnOptions { cwd: cwd.clone() },
        )
        .unwrap();
    assert_eq!(
        registry
            .target(&interactive.session_id[..9])
            .unwrap()
            .session_id,
        interactive.session_id
    );
    registry.submit(&interactive.session_id, "mundo").unwrap();
    let result = registry.wait(&interactive.session_id, 15.0).await.unwrap();
    assert!(
        !result.timed_out && result.output.contains("got:mundo"),
        "output: {}",
        result.output
    );
    for error in [
        registry.write(&interactive.session_id, "x").unwrap_err(),
        registry.submit(&interactive.session_id, "x").unwrap_err(),
        registry.close(&interactive.session_id).unwrap_err(),
    ] {
        assert!(error.contains("is not running"), "{error}");
    }
    let live = registry
        .spawn(&long_command(), SpawnOptions { cwd: cwd.clone() })
        .unwrap();
    registry.close(&live.session_id).unwrap();
    for error in [
        registry.write(&live.session_id, "x").unwrap_err(),
        registry.submit(&live.session_id, "x").unwrap_err(),
        registry.close(&live.session_id).unwrap_err(),
    ] {
        assert!(error.contains("stdin is not available"), "{error}");
    }
    let timeout = registry.wait(&live.session_id, 0.1).await.unwrap();
    assert!(timeout.timed_out && timeout.info.running);
    let killed = registry.kill(&live.session_id).await.unwrap();
    assert!(!killed.running && killed.completion_reason.as_deref() == Some("killed"));
    assert!(!registry.kill(&live.session_id).await.unwrap().running);
    let flood = registry
        .spawn(&flood_command(), SpawnOptions { cwd: cwd.clone() })
        .unwrap();
    let flooded = registry.wait(&flood.session_id, 60.0).await.unwrap();
    assert!(!flooded.timed_out);
    assert_eq!(flooded.info.output_chars, 200_000);
    assert!(flooded.output.chars().count() <= 2_000);
    let a = registry
        .spawn(&long_command(), SpawnOptions { cwd: cwd.clone() })
        .unwrap();
    let b = registry
        .spawn(&long_command(), SpawnOptions { cwd: cwd.clone() })
        .unwrap();
    registry.shutdown(3_000).await;
    let entries = registry.list();
    assert!(
        entries
            .iter()
            .filter(|entry| entry.session_id == a.session_id || entry.session_id == b.session_id)
            .all(|entry| !entry.running)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn process_tool_lists_polls_waits_and_obeys_policy() {
    let dir = tempfile::tempdir().unwrap();
    let registry = Arc::new(ProcessRegistry::new());
    let mut tools = ToolRegistry::new();
    tools
        .register(Arc::new(ProcessManageTool::new(registry.clone())))
        .unwrap();
    assert_eq!(
        tools.get("process_manage").unwrap().name(),
        "process_manage"
    );
    let listed = tools
        .run(
            &policy(BTreeMap::new()),
            None,
            "process_manage",
            json!({"action": "list"}),
        )
        .await
        .unwrap();
    let parsed: Value = serde_json::from_str(&listed.content).unwrap();
    assert_eq!(parsed["action"], "list");
    assert_eq!(parsed["processes"], json!([]));
    let info = registry
        .spawn(
            &echo_command("gestionado"),
            SpawnOptions {
                cwd: dir.path().to_path_buf(),
            },
        )
        .unwrap();
    let waited = tools
        .run(
            &policy(BTreeMap::new()),
            None,
            "process_manage",
            json!({"action": "wait", "session_id": info.session_id, "timeout": 10}),
        )
        .await
        .unwrap();
    let parsed: Value = serde_json::from_str(&waited.content).unwrap();
    assert_eq!(parsed["action"], "wait");
    assert_eq!(parsed["timed_out"], false);
    assert!(parsed["output"].as_str().unwrap().contains("gestionado"));
    let missing = tools
        .run(
            &policy(BTreeMap::new()),
            None,
            "process_manage",
            json!({"action": "poll"}),
        )
        .await
        .unwrap_err();
    assert!(missing.to_string().contains("requires session_id"));
    let mut deny_list = BTreeMap::new();
    deny_list.insert(
        "process_manage".to_owned(),
        ToolRule::Actions(BTreeMap::from([("list".to_owned(), ActionRule::Deny)])),
    );
    let denied = tools
        .run(
            &policy(deny_list),
            None,
            "process_manage",
            json!({"action": "list"}),
        )
        .await
        .unwrap_err();
    assert!(matches!(denied, ToolError::Denied(_)));
    let polled = tools
        .run(
            &policy(BTreeMap::new()),
            None,
            "process_manage",
            json!({"action": "poll", "session_id": info.session_id}),
        )
        .await
        .unwrap();
    let parsed: Value = serde_json::from_str(&polled.content).unwrap();
    assert_eq!(parsed["info"]["completion_reason"], "exited");
}
