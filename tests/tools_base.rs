use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;

use kou::tools::base::{BaseToolsConfig, base_tools, base_tools_with};
use kou::tools::{
    ActionRule, Policy, PolicyOptions, Tool, ToolError, ToolOutput, ToolRegistry, ToolRule,
};
use serde_json::{Value, json};

fn tool<'a>(tools: &'a [Arc<dyn Tool>], name: &str) -> &'a Arc<dyn Tool> {
    tools
        .iter()
        .find(|tool| tool.name() == name)
        .unwrap_or_else(|| panic!("missing tool {name}"))
}

fn parse(output: ToolOutput) -> Value {
    serde_json::from_str(&output.content).expect("tool output is JSON")
}

fn call(
    runtime: &tokio::runtime::Runtime,
    tools: &[Arc<dyn Tool>],
    name: &str,
    args: Value,
) -> Result<Value, ToolError> {
    runtime.block_on(tool(tools, name).run(args)).map(parse)
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

#[test]
fn notes_and_skills_written_by_the_agent_keep_their_rules_and_reach_the_next_instructions() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_path_buf();
    let (profile, skills) = (data.join("profiles/default"), data.join("skills"));
    fs::create_dir_all(&profile).unwrap();
    fs::create_dir_all(skills.join("kou-ops")).unwrap();
    let mut config = BaseToolsConfig::new(data.clone());
    config.profile_dir = profile.clone();
    config.skills_dirs = vec![skills.clone()];
    config.protected_write_roots = vec![skills.join("kou-ops")];
    let mut tools = base_tools_with(config);
    tools.push(Arc::new(kou::tools::MemoryTool::new(
        &data,
        data.join("memory"),
    )));
    let rt = runtime();
    let options = kou::agent::SystemOptions {
        data_dir: data.clone(),
        agent_id: "kou".into(),
        skills_dirs: vec![skills],
        ..Default::default()
    };
    let instructions = || kou::agent::get_frozen_system(&options).unwrap().system;
    assert!(!instructions().contains("NOTE-SENTINEL"));

    let memory = "profiles/default/MEMORY.md";
    let read = json!({"action": "read", "path": memory, "raw": true});
    let version = call(&rt, &tools, "memory", read).unwrap()["version"].clone();
    let note = json!({"action": "write", "path": memory, "content": "NOTE-SENTINEL\n", "version": version});
    call(&rt, &tools, "memory", note).unwrap();
    assert!(instructions().contains("NOTE-SENTINEL"));
    let skill =
        "---\nname: baking\ndescription: Bread at home.\nversion: 1.0.0\n---\n\n## Steps\nx\n";
    let write = |path: &str, content: &str| {
        let args = json!({"path": path, "content": content});
        call(&rt, &tools, "write", args)
    };
    write("skills/baking/SKILL.md", skill).unwrap();
    assert!(instructions().contains("Bread at home."));

    let too_long = "x".repeat(20_000);
    assert!(write("profiles/default/USER.md", &too_long).is_err());
    assert!(
        !fs::read_to_string(profile.join("USER.md"))
            .unwrap()
            .contains("xxx")
    );
    let guarded = write("skills/kou-ops/SKILL.md", skill).unwrap_err();
    assert!(
        guarded
            .to_string()
            .contains("outside the reviewer's write scope")
    );
}

#[test]
fn write_and_read_flow_with_ranges_guards_and_truncation() {
    let dir = tempfile::tempdir().unwrap();
    let tools = base_tools(dir.path().to_path_buf());
    let rt = runtime();

    let written = call(
        &rt,
        &tools,
        "write",
        json!({"path": "notes/a.txt", "content": "alpha\n"}),
    )
    .unwrap();
    assert!(written["bytes"].as_u64().unwrap() >= 6);
    let read = call(&rt, &tools, "read", json!({"path": "notes/a.txt"})).unwrap();
    assert_eq!(
        read["content"].as_str().unwrap().replace("\r\n", "\n"),
        "alpha\n"
    );

    fs::write(dir.path().join("existing.txt"), "old\n").unwrap();
    let refused = call(
        &rt,
        &tools,
        "write",
        json!({"path": "existing.txt", "content": "new\n"}),
    )
    .unwrap_err()
    .to_string();
    assert!(refused.contains("read it first"), "{refused}");
    assert_eq!(
        fs::read_to_string(dir.path().join("existing.txt")).unwrap(),
        "old\n"
    );
    call(&rt, &tools, "read", json!({"path": "existing.txt"})).unwrap();
    call(
        &rt,
        &tools,
        "write",
        json!({"path": "existing.txt", "content": "new\n"}),
    )
    .unwrap();
    fs::write(dir.path().join("existing.txt"), "tampered\n").unwrap();
    let stale = call(
        &rt,
        &tools,
        "write",
        json!({"path": "existing.txt", "content": "again\n"}),
    )
    .unwrap_err()
    .to_string();
    assert!(
        stale.contains("changed on disk since it was read"),
        "{stale}"
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("existing.txt")).unwrap(),
        "tampered\n"
    );

    fs::write(dir.path().join("lines.txt"), "one\ntwo\nthree\nfour").unwrap();
    let slice = call(
        &rt,
        &tools,
        "read",
        json!({"path": "lines.txt", "offset": 2, "limit": 2}),
    )
    .unwrap();
    assert_eq!(slice["content"], "two\nthree");
    assert_eq!(
        slice["range"],
        json!({"offset": 2, "lines": 2, "totalLines": 4})
    );
    let past = call(
        &rt,
        &tools,
        "read",
        json!({"path": "lines.txt", "offset": 99}),
    )
    .unwrap();
    assert_eq!(past["content"], "");
    assert_eq!(past["range"]["lines"], 0);

    let huge = format!("HEAD{}TAIL", "x".repeat(200_000));
    fs::write(dir.path().join("huge.txt"), huge).unwrap();
    let truncated = call(&rt, &tools, "read", json!({"path": "huge.txt"})).unwrap();
    let content = truncated["content"].as_str().unwrap();
    assert!(content.starts_with("HEAD"));
    assert!(content.ends_with("TAIL"));
    assert!(content.contains("[...truncated "));
    assert!(content.contains(" chars...]"));
}

#[test]
fn edit_flow_matches_exact_and_fuzzy_keeping_endings_and_bom() {
    let dir = tempfile::tempdir().unwrap();
    let tools = base_tools(dir.path().to_path_buf());
    let rt = runtime();
    let path = dir.path().join("note.txt");
    fs::write(&path, "alpha\nbeta\ngamma\n").unwrap();

    let exact = call(
        &rt,
        &tools,
        "edit",
        json!({"path": "note.txt", "oldText": "beta", "newText": "delta"}),
    )
    .unwrap();
    assert_eq!(exact["strategy"], "exact");
    let fuzzy = call(
        &rt,
        &tools,
        "edit",
        json!({"path": "note.txt", "oldText": "  delta  ", "newText": "omega"}),
    )
    .unwrap();
    assert_eq!(fuzzy["strategy"], "line_trimmed");
    assert_eq!(fs::read_to_string(&path).unwrap(), "alpha\nomega\ngamma\n");

    let duplicate = call(
        &rt,
        &tools,
        "edit",
        json!({"path": "note.txt", "oldText": "a", "newText": "b"}),
    )
    .unwrap_err()
    .to_string();
    assert!(duplicate.contains("appears"), "{duplicate}");
    let missing = call(
        &rt,
        &tools,
        "edit",
        json!({"path": "note.txt", "oldText": "nothing here", "newText": "x"}),
    )
    .unwrap_err()
    .to_string();
    assert!(missing.contains("oldText not found"), "{missing}");

    fs::write(&path, "a\r\nfoo\r\nb\r\n").unwrap();
    call(
        &rt,
        &tools,
        "edit",
        json!({"path": "note.txt", "oldText": "foo", "newText": "one\ntwo"}),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "a\r\none\r\ntwo\r\nb\r\n"
    );

    fs::write(&path, "\u{FEFF}price\r\nend\r\n").unwrap();
    call(
        &rt,
        &tools,
        "edit",
        json!({"path": "note.txt", "oldText": " price ", "newText": "a\nprice"}),
    )
    .unwrap();
    call(
        &rt,
        &tools,
        "edit",
        json!({"path": "note.txt", "oldText": "price", "newText": "$& costs $$5"}),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "\u{FEFF}a\r\n$& costs $$5\r\nend\r\n"
    );
}

#[test]
fn search_flow_covers_content_files_glob_limits_and_errors() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("src")).unwrap();
    fs::create_dir_all(dir.path().join("node_modules")).unwrap();
    fs::write(
        dir.path().join("src/a.ts"),
        "const giraffe = 1;\nconst Giraffe = 2;\n",
    )
    .unwrap();
    fs::write(dir.path().join("notes.md"), "the giraffe sleeps\n").unwrap();
    fs::write(dir.path().join("node_modules/lib.js"), "giraffe\n").unwrap();
    fs::write(dir.path().join("big.txt"), vec![b'x'; 5_000_001]).unwrap();
    let tools = base_tools(dir.path().to_path_buf());
    let rt = runtime();

    let content = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "giraffe", "path": ".", "limit": 50}),
    )
    .unwrap();
    assert_eq!(content["total"], 2);
    let paths: Vec<&str> = content["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["path"].as_str().unwrap())
        .collect();
    assert!(paths.iter().any(|path| path.ends_with("a.ts")));
    assert!(paths.iter().any(|path| path.ends_with("notes.md")));
    assert!(!paths.iter().any(|path| path.contains("node_modules")));

    let insensitive = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "giraffe", "path": ".", "ignoreCase": true, "limit": 50}),
    )
    .unwrap();
    assert_eq!(insensitive["total"], 3);
    let regex = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "giraffe(?= = \\d)", "path": "src", "regex": true, "limit": 50}),
    )
    .unwrap();
    assert_eq!(regex["total"], 1);
    assert_eq!(regex["matches"][0]["line"], 1);

    let names = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "\\.ts$", "path": ".", "mode": "files", "regex": true, "limit": 50}),
    )
    .unwrap();
    assert_eq!(names["total"], 1);
    assert!(
        names["matches"][0]["path"]
            .as_str()
            .unwrap()
            .ends_with("a.ts")
    );

    let globbed = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "const", "path": ".", "glob": "src/**/*.ts", "limit": 50}),
    )
    .unwrap();
    assert_eq!(globbed["total"], 2);
    let limited = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "giraffe", "path": ".", "limit": 1}),
    )
    .unwrap();
    assert_eq!(limited["total"], 1);
    assert_eq!(limited["truncated"], true);

    let skipped = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "NEEDLE", "path": ".", "limit": 50}),
    )
    .unwrap();
    assert_eq!(skipped["matches"].as_array().unwrap().len(), 0);
    assert!(skipped["skippedLarge"].as_u64().unwrap() >= 1);

    let missing = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "x", "path": "missing"}),
    )
    .unwrap_err()
    .to_string();
    assert!(missing.contains("does not exist"), "{missing}");
    let invalid = call(
        &rt,
        &tools,
        "search_files",
        json!({"query": "(", "regex": true}),
    )
    .unwrap_err()
    .to_string();
    assert!(invalid.contains("invalid regex"), "{invalid}");
}

// PowerShell looks through every installed module before its first cmdlet, which can take half a
// minute on a machine with many of them; .NET calls do not.
#[cfg(windows)]
const SHELL_EXIT: &str = "[Console]::Out.WriteLine('hello'); exit 3";
#[cfg(not(windows))]
const SHELL_EXIT: &str = "echo hello; exit 3";
#[cfg(windows)]
const SHELL_CWD: &str = "[Console]::Out.Write([IO.File]::ReadAllText(\"$PWD/marker.txt\"))";
#[cfg(not(windows))]
const SHELL_CWD: &str = "cat marker.txt";
#[cfg(windows)]
const SHELL_SLEEP: &str =
    "[Console]::Out.WriteLine('partial-out'); [Threading.Thread]::Sleep(10000)";
#[cfg(not(windows))]
const SHELL_SLEEP: &str = "echo partial-out; sleep 10";

#[test]
fn shell_flow_reports_exit_code_cwd_and_times_out() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("sub")).unwrap();
    fs::write(dir.path().join("sub/marker.txt"), "inside-sub\n").unwrap();
    let tools = base_tools(dir.path().to_path_buf());
    let rt = runtime();

    let failed = call(
        &rt,
        &tools,
        "bash",
        json!({"command": SHELL_EXIT, "timeoutMs": 60_000, "cwd": ".", "background": false}),
    )
    .unwrap();
    assert_eq!(failed["exit_code"], 3);
    assert!(failed["stdout"].as_str().unwrap().contains("hello"));
    assert!(!failed["shell"].as_str().unwrap().is_empty());

    let cwd = call(
        &rt,
        &tools,
        "bash",
        json!({"command": SHELL_CWD, "timeoutMs": 20_000, "cwd": "sub"}),
    )
    .unwrap();
    assert_eq!(cwd["exit_code"], 0);
    assert!(cwd["stdout"].as_str().unwrap().contains("inside-sub"));

    let timed = call(
        &rt,
        &tools,
        "bash",
        json!({"command": SHELL_SLEEP, "timeoutMs": 3_000, "cwd": "."}),
    )
    .unwrap_err()
    .to_string();
    assert!(timed.contains("Command timed out"), "{timed}");
    assert!(timed.contains("3000 ms"), "{timed}");
    assert!(timed.contains("partial stdout:"), "{timed}");
    assert!(timed.contains("partial-out"), "{timed}");

    let empty = call(&rt, &tools, "bash", json!({"command": "   "}))
        .unwrap_err()
        .to_string();
    assert!(empty.contains("non-empty command"), "{empty}");
    let missing_cwd = call(
        &rt,
        &tools,
        "bash",
        json!({"command": SHELL_EXIT, "cwd": "nope"}),
    )
    .unwrap_err()
    .to_string();
    assert!(missing_cwd.contains("not a directory"), "{missing_cwd}");
}

#[test]
fn base_tools_register_and_run_through_policy() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().to_path_buf();
    let rt = runtime();
    let mut registry = ToolRegistry::new();
    for tool in base_tools(workspace) {
        registry.register(tool).unwrap();
    }
    let names = registry.names();
    for expected in ["read", "write", "edit", "search_files", "bash"] {
        assert!(names.iter().any(|name| name == expected), "{expected}");
    }
    let definitions = registry.definitions(None);
    assert_eq!(definitions.len(), 5);
    for definition in &definitions {
        assert_eq!(definition.function.parameters["type"], "object");
    }

    let open = Policy::new(PolicyOptions::default());
    rt.block_on(registry.run(
        &open,
        None,
        "write",
        json!({"path": "a.txt", "content": "hi\n"}),
    ))
    .unwrap();
    let read = rt
        .block_on(registry.run(&open, None, "read", json!({"path": "a.txt"})))
        .unwrap();
    let content = parse(read)["content"]
        .as_str()
        .unwrap()
        .replace("\r\n", "\n");
    assert_eq!(content, "hi\n");
    assert!(dir.path().join("a.txt").exists());

    let mut rules = BTreeMap::new();
    rules.insert("bash".to_owned(), ToolRule::Whole(ActionRule::Deny));
    let blocked = Policy::new(PolicyOptions {
        tool_rules: rules,
        ..PolicyOptions::default()
    });
    let denied = rt
        .block_on(registry.run(&blocked, None, "bash", json!({"command": "echo nope"})))
        .unwrap_err();
    assert!(matches!(denied, ToolError::Denied(_)));
    assert!(denied.to_string().contains("explicit deny rule"));
}
