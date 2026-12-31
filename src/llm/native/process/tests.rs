use super::*;

#[test]
fn private_folders_only_clean_names_that_belong_to_a_dead_process() {
    let dir = tempfile::tempdir().unwrap();
    let dead_pid = u32::MAX;
    let current_pid = std::process::id();
    for name in [
        format!("kou-grok-{dead_pid}-old"),
        format!("kou-grok-{current_pid}-live"),
        "kou-grok-notapid-old".to_owned(),
        format!("kou-grok-{dead_pid}"),
    ] {
        fs::create_dir_all(dir.path().join(&name)).unwrap();
    }
    clean_old_folders_in(dir.path(), "kou-grok-");
    assert!(!dir.path().join(format!("kou-grok-{dead_pid}-old")).exists());
    assert!(
        dir.path()
            .join(format!("kou-grok-{current_pid}-live"))
            .exists()
    );
    assert!(dir.path().join("kou-grok-notapid-old").exists());
    assert!(dir.path().join(format!("kou-grok-{dead_pid}")).exists());
}
