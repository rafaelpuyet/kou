// Skills end to end: frontmatter, discovery order, managed writes and backups, archive,
// deterministic curation, product sync and path containment.
use std::fs;
use std::path::Path;

use chrono::Utc;
use kou::skills::{
    ARCHIVE_DIR, CuratorOptions, SkillState, assert_skill_name, build_skills_index,
    default_product_skills_dir, delete_skill, description_for_index, extract_frontmatter,
    fingerprint_skill, is_valid_skill_name, list_archived, list_skills, load_skills_index,
    primary_skill_dir, product_skills_dir, prune_skills, read_product_manifest, read_skill,
    restore_archived_skill, restore_product_skill, skill_write_target, skills_dirs_for,
    sync_product_skills, validate_skill, write_skill,
};
use tempfile::tempdir;

fn skill_body(name: &str, description: &str, body: &str) -> String {
    format!(
        "---\nname: {name}\ndescription: {description}\nversion: 0.1.0\n---\n\n# {name}\n\n\
         ## When-to-Use\nWhen asked.\n\n## Procedure\n{body}\n"
    )
}

fn put_skill(root: &Path, name: &str, content: &str) {
    let dir = root.join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), content).unwrap();
}

fn put_archived(root: &Path, dir_name: &str, content: &str) {
    let dir = root.join(ARCHIVE_DIR).join(dir_name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), content).unwrap();
}

fn body_of(root: &Path, name: &str) -> String {
    fs::read_to_string(root.join(name).join("SKILL.md")).unwrap()
}

fn opts(stale: f64, archive: f64) -> CuratorOptions {
    CuratorOptions {
        stale_after_days: Some(stale),
        archive_after_days: Some(archive),
        now: Some(Utc::now()),
    }
}

#[test]
fn skills_parse_valid_frontmatter_and_tolerate_invalid_files() {
    let (long_61, long_62) = ("a".repeat(61), "a".repeat(62));
    for valid in ["ab", "my-skill", "skill_name", long_61.as_str()] {
        assert!(is_valid_skill_name(valid), "{valid}");
    }
    for invalid in ["", "a", "My-Skill", "my skill", "-skill", long_62.as_str()] {
        assert!(!is_valid_skill_name(invalid), "{invalid:?}");
    }
    let valid = validate_skill(
        &skill_body("my-skill", "a test guide", "Body."),
        Some("my-skill"),
    );
    assert!(valid.ok && valid.reason.is_empty(), "{}", valid.reason);
    assert!(!validate_skill("## When-to-Use\na\n", Some("x")).ok);
    let shipped = "---\nname: minimal\ndescription: \"what it does. Use for: x. Not for: y.\"\n---\n\n# Minimal\n\n## When it applies\nWhen asked.\n";
    let parsed = validate_skill(shipped, Some("minimal"));
    assert!(parsed.ok && parsed.warnings.is_empty(), "{}", parsed.reason);
    let fm = extract_frontmatter("---\nname: minimal\ndescription: \"what it does\"\n---\nbody")
        .unwrap();
    assert_eq!(fm.fields.get("name").map(String::as_str), Some("minimal"));
    assert_eq!(
        fm.fields.get("description").map(String::as_str),
        Some("what it does")
    );
    assert_eq!(fm.rest, "body");
    assert!(!validate_skill(&skill_body("one", "a", "b"), Some("two")).ok);

    let dir = tempdir().unwrap();
    let root = dir.path();
    put_skill(
        root,
        "active",
        &skill_body("active", "a test guide", "Body."),
    );
    put_skill(root, "bad", "# no frontmatter\n\nnothing\n");
    fs::create_dir_all(root.join("noskill")).unwrap();
    fs::create_dir_all(root.join("Bad Name")).unwrap();
    put_archived(
        root,
        "saved-2026-10-01T00-00-00-000Z",
        &skill_body("saved", "saved guide", "Body."),
    );
    let dirs = [root.to_path_buf()];
    let cards = list_skills(&dirs);
    let summary: Vec<(&str, SkillState, bool)> = cards
        .iter()
        .map(|card| (card.skill.as_str(), card.state, card.valid))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("active", SkillState::Active, true),
            ("bad", SkillState::Active, false),
            ("saved", SkillState::Archived, true),
        ]
    );
    let active = read_skill(&dirs, "active").unwrap();
    assert_eq!(
        (active.name.as_str(), active.description.as_deref()),
        ("active", Some("a test guide"))
    );
    let err = read_skill(&dirs, "bad").unwrap_err().to_string();
    assert!(err.starts_with("invalid skill (bad): "), "{err}");
    let missing = read_skill(&dirs, "missing").unwrap_err().to_string();
    assert!(missing.contains("cannot read skill 'missing'"), "{missing}");
    let index = load_skills_index(&dirs);
    assert!(index.contains("- active: a test guide"), "{index}");
    assert!(index.contains("- bad: nothing"), "{index}");
    assert_eq!(build_skills_index(&[]), "");
    assert_eq!(
        description_for_index(None, Some("# Title\n  First line.\n")),
        "First line."
    );
    assert_eq!(
        description_for_index(Some("declared\ndesc"), Some("ignored")),
        "declared desc"
    );
}

#[test]
fn profile_skills_shadow_shared_skills_without_duplicates() {
    let dir = tempdir().unwrap();
    let base = dir.path();
    let profile_root = base.join("profiles").join("work");
    let profile = profile_root.join("skills");
    let shared = base.join("shared");
    assert_eq!(
        skills_dirs_for(&profile_root, &shared),
        vec![profile.clone(), shared.clone()]
    );
    assert_eq!(
        primary_skill_dir(&[profile.clone(), shared.clone()]),
        profile
    );
    put_skill(
        &profile,
        "foo",
        &skill_body("foo", "profile guide", "PROFILE"),
    );
    put_skill(&shared, "foo", &skill_body("foo", "shared guide", "SHARED"));
    put_skill(
        &shared,
        "kou-ops",
        &skill_body("kou-ops", "ops guide", "SHARED"),
    );
    let dirs = vec![profile.clone(), shared.clone()];
    let read = read_skill(&dirs, "foo").unwrap();
    assert!(read.content.contains("PROFILE"));
    assert_eq!(read.description.as_deref(), Some("profile guide"));
    let cards = list_skills(&dirs);
    let names: Vec<&str> = cards.iter().map(|card| card.skill.as_str()).collect();
    assert_eq!(names, vec!["foo", "kou-ops"]);
    assert_eq!(cards[0].description.as_deref(), Some("profile guide"));
    let index = load_skills_index(&dirs);
    assert!(
        index.contains("- foo: profile guide") && index.contains("- kou-ops: ops guide"),
        "{index}"
    );

    let bundled = list_skills(&[default_product_skills_dir(base)]);
    assert!(
        bundled
            .iter()
            .any(|card| card.skill == "kou-ops" && card.valid)
    );
    let server = base.join("resources").join("server");
    put_skill(
        &server.join("skills"),
        "kou-ops",
        &skill_body("kou-ops", "ops", "shipped"),
    );
    fs::create_dir_all(server.join("dist")).unwrap();
    let module = server.join("dist").join("app.js");
    fs::write(&module, "").unwrap();
    assert_eq!(
        product_skills_dir(&module, &base.join("state")),
        server.join("skills")
    );
}

#[test]
fn writing_a_skill_is_atomic_keeps_a_backup_and_rereads_from_disk() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let dirs = [root.to_path_buf()];
    let path = write_skill(
        root,
        "orders",
        &skill_body("orders", "Check live orders.", "Follow the checklist."),
    )
    .unwrap();
    assert_eq!(path, root.join("orders").join("SKILL.md"));
    let initial = read_skill(&dirs, "orders").unwrap();
    assert_eq!(initial.description.as_deref(), Some("Check live orders."));
    write_skill(
        root,
        "orders",
        &skill_body("orders", "Check refunds.", "Follow the checklist."),
    )
    .unwrap();
    let updated = read_skill(&dirs, "orders").unwrap();
    assert_eq!(updated.description.as_deref(), Some("Check refunds."));
    assert!(updated.content.contains("Check refunds."));
    let backups: Vec<String> = fs::read_dir(root.join(".backups"))
        .unwrap()
        .map(|entry| fs::read_to_string(entry.unwrap().path()).unwrap())
        .collect();
    assert!(
        backups
            .iter()
            .any(|text| text.contains("Check live orders."))
    );
    assert!(write_skill(root, "orders", "no frontmatter").is_err());
    assert!(write_skill(root, "Bad", &skill_body("Bad", "x", "y")).is_err());
    assert_eq!(body_of(root, "orders"), updated.content);
    assert!(delete_skill(root, "orders").unwrap());
    assert!(!root.join("orders").exists());
    assert!(!delete_skill(root, "orders").unwrap());
}

#[test]
fn archived_skills_restore_newest_without_overwriting_live_ones() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    put_archived(root, "my-skill-2026-10-01T00-00-00-000Z", "older");
    put_archived(root, "my-skill-2026-11-01T00-00-00-000Z", "newer");
    assert_eq!(
        restore_archived_skill(root, "my-skill"),
        Some(root.join("my-skill").join("SKILL.md"))
    );
    assert_eq!(body_of(root, "my-skill"), "newer");
    assert_eq!(list_archived(root), vec!["my-skill"]);
    put_skill(root, "live", "live body");
    put_archived(root, "live-2026-10-01T00-00-00-000Z", "archived body");
    assert_eq!(
        restore_archived_skill(root, "live"),
        Some(root.join("live").join("SKILL.md"))
    );
    assert!(body_of(root, "live").contains("live body"));
    put_archived(root, "Bad-2026-10-01T00-00-00-000Z", "bad");
    put_archived(root, "foo-2026-10-01T00-00-00-000Z", "foo");
    put_archived(root, "bar", "bar");
    put_archived(root, "Bad Name", "bad name");
    assert_eq!(
        (
            restore_archived_skill(root, "Bad"),
            restore_archived_skill(root, "missing")
        ),
        (None, None)
    );
    let mut archived = list_archived(root);
    archived.sort();
    assert_eq!(archived, vec!["bar", "foo", "live", "my-skill"]);
}

#[test]
fn curator_marks_stale_archives_and_reading_restores_without_deleting() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    put_skill(root, "old", &skill_body("old", "old guide", "Body."));
    fs::create_dir_all(root.join("noskill")).unwrap();
    let stale = prune_skills(root, &opts(0.0, 100.0));
    assert_eq!(stale.marked_stale, vec!["old"]);
    assert!(stale.archived.is_empty());
    assert_eq!(
        prune_skills(root, &opts(100.0, 200.0)).reactivated,
        vec!["old"]
    );
    let result = prune_skills(root, &opts(0.0, 0.0));
    assert_eq!(result.archived, vec!["old"]);
    assert_eq!(result.reviewed, 1);
    assert!(!root.join("old").exists() && root.join("noskill").exists());
    assert_eq!(list_archived(root), vec!["old"]);
    let dirs = [root.to_path_buf()];
    assert_eq!(read_skill(&dirs, "old").unwrap().name, "old");
    assert!(root.join("old").join("SKILL.md").is_file());
    assert!(!root.join(ARCHIVE_DIR).join("old").exists());
    assert!(list_archived(root).is_empty());
}

#[test]
fn product_skills_sync_refresh_local_edits_and_keep_curator_away() {
    let dir = tempdir().unwrap();
    let base = dir.path();
    let (install, product) = (base.join("install"), base.join("product"));
    for (name, body) in [
        ("ops", "v1"),
        ("mine", "v1"),
        ("gone", "v1"),
        ("new-skill", "shipped"),
    ] {
        put_skill(&product, name, &skill_body(name, "a guide", body));
    }
    let references = product.join("new-skill").join("references");
    fs::create_dir_all(&references).unwrap();
    fs::write(references.join("deep.md"), "deep").unwrap();
    let dirs = vec![install.clone(), product.clone()];
    let mut added = sync_product_skills(&dirs).unwrap().added;
    added.sort();
    assert_eq!(added, vec!["gone", "mine", "new-skill", "ops"]);
    assert_eq!(
        fs::read_to_string(install.join("new-skill/references/deep.md")).unwrap(),
        "deep"
    );
    assert_eq!(
        read_product_manifest(&install).get("new-skill"),
        Some(&fingerprint_skill(&product.join("new-skill")).unwrap())
    );
    put_skill(
        &install,
        "mine",
        &skill_body("mine", "local guide", "local learning"),
    );
    put_skill(&product, "ops", &skill_body("ops", "a guide", "v2"));
    put_skill(&product, "mine", &skill_body("mine", "a guide", "v2"));
    fs::remove_dir_all(install.join("gone")).unwrap();
    put_skill(&product, "gone", &skill_body("gone", "a guide", "v2"));
    let sync = sync_product_skills(&dirs).unwrap();
    assert_eq!(sync.refreshed, vec!["ops".to_owned()]);
    assert_eq!(sync.edited, vec!["mine".to_owned()]);
    assert_eq!(sync.deleted, vec!["gone".to_owned()]);
    assert!(sync.added.is_empty());
    assert!(
        body_of(&install, "ops").contains("v2")
            && body_of(&install, "mine").contains("local learning")
    );
    assert!(!install.join("gone").exists() && read_product_manifest(&install).contains_key("gone"));

    put_skill(&install, "own", &skill_body("own", "own guide", "Body."));
    assert_eq!(
        prune_skills(&install, &opts(0.0, 0.0)).archived,
        vec!["own"]
    );
    assert!(install.join("ops").join("SKILL.md").is_file());
    put_skill(&install, "ops", &skill_body("ops", "a guide", "tangled"));
    let reset = restore_product_skill(&dirs, "ops").unwrap().unwrap();
    assert_eq!(reset.name, "ops");
    assert!(body_of(&install, "ops").contains("v2"));
    assert_eq!(
        read_product_manifest(&install).get("ops"),
        Some(&fingerprint_skill(&product.join("ops")).unwrap())
    );
    assert!(restore_product_skill(&dirs, "absent").unwrap().is_none());
}

#[test]
fn skill_paths_cannot_escape_their_root() {
    let dir = tempdir().unwrap();
    let base = dir.path();
    let (root, outside) = (base.join("skills"), base.join("outside"));
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let outside_body = skill_body("outside", "outside guide", "untouched");
    fs::write(outside.join("SKILL.md"), &outside_body).unwrap();
    let dirs = vec![root.clone()];
    for bad in ["../outside", "a/b", "bad name", "", "-bad"] {
        assert!(assert_skill_name(bad).is_err(), "{bad:?}");
        assert!(read_skill(&dirs, bad).is_err());
        assert!(write_skill(&root, bad, &skill_body("outside", "x", "y")).is_err());
        assert!(delete_skill(&root, bad).is_err());
    }
    assert_eq!(
        fs::read_to_string(outside.join("SKILL.md")).unwrap(),
        outside_body
    );
    let skill = root.join("orders").join("SKILL.md");
    assert_eq!(skill_write_target(&skill, &dirs).as_deref(), Some("orders"));
    for escaped in [
        root.join("orders/notes.md"),
        root.join("orders/sub/SKILL.md"),
        root.join("SKILL.md"),
        root.join("Bad/SKILL.md"),
        outside.join("SKILL.md"),
        root.join("orders/../../outside/SKILL.md"),
        base.join("skills-other/orders/SKILL.md"),
    ] {
        assert_eq!(
            skill_write_target(&escaped, &dirs),
            None,
            "{}",
            escaped.display()
        );
    }
    write_skill(
        &root,
        "outside",
        &skill_body("outside", "inside guide", "inside"),
    )
    .unwrap();
    assert!(root.join("outside").join("SKILL.md").is_file());
    assert_eq!(
        fs::read_to_string(outside.join("SKILL.md")).unwrap(),
        outside_body
    );
    assert!(delete_skill(&root, "outside").unwrap());
    assert!(outside.join("SKILL.md").is_file());
    assert!(!delete_skill(&root, "ghost").unwrap());
}
