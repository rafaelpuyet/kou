// SQL schema of the tables each migration creates.

pub const BASELINE_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
    name TEXT, at TEXT NOT NULL, raw TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_messages_agent ON messages(agent);
  CREATE TABLE IF NOT EXISTS meta(
    agent TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS summaries(agent TEXT PRIMARY KEY, body TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS notices(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_notices_agent ON notices(agent);
  CREATE TABLE IF NOT EXISTS pending_subagent_results(
    agent TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, ok INTEGER NOT NULL,
    PRIMARY KEY (agent, id, at)
  );
  CREATE TABLE IF NOT EXISTS sessions(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_at TEXT NOT NULL,
    model_profile TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS sets(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS set_tags(
    set_id INTEGER NOT NULL,
    tag TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (set_id, tag),
    FOREIGN KEY (set_id) REFERENCES sets(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS records(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id INTEGER NOT NULL,
    identifier TEXT NOT NULL UNIQUE COLLATE NOCASE,
    platform TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    context TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (set_id) REFERENCES sets(id)
  );
  CREATE INDEX IF NOT EXISTS idx_records_set ON records(set_id);
  CREATE TABLE IF NOT EXISTS record_tags(
    record_id INTEGER NOT NULL,
    tag TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (record_id, tag),
    FOREIGN KEY (record_id) REFERENCES records(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS record_links(
    from_id INTEGER NOT NULL,
    to_id INTEGER NOT NULL,
    type TEXT NOT NULL COLLATE NOCASE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (from_id, to_id, type),
    FOREIGN KEY (from_id) REFERENCES records(id) ON DELETE CASCADE,
    FOREIGN KEY (to_id) REFERENCES records(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS notification_inboxes (
    id TEXT PRIMARY KEY, cursor TEXT, last_polled_at TEXT, last_collection_error TEXT
  );
  CREATE TABLE IF NOT EXISTS notification_cases (
    id TEXT PRIMARY KEY, inbox TEXT NOT NULL, thread_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0, changed_at INTEGER NOT NULL,
    opened_at INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL DEFAULT 0,
    dispatched INTEGER NOT NULL DEFAULT 0, resolution TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_open_notification_thread
    ON notification_cases(inbox, thread_id) WHERE resolution IS NULL;
  CREATE INDEX IF NOT EXISTS idx_open_notification_cases
    ON notification_cases(inbox, changed_at) WHERE resolution IS NULL;
  CREATE TABLE IF NOT EXISTS notification_events (
    inbox TEXT NOT NULL, id TEXT NOT NULL, case_id TEXT NOT NULL,
    at TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(inbox, id)
  );
  CREATE INDEX IF NOT EXISTS idx_notification_case_events ON notification_events(case_id);
"#;

pub const PUSH_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS push_devices(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    public_key TEXT,
    created_at INTEGER NOT NULL,
    last_seen INTEGER,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_push_devices_token ON push_devices(token_hash);
  CREATE TABLE IF NOT EXISTS push_codes(
    code TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
"#;

pub const PAIR_LIMITS_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS push_pair_limits(
    key_hash TEXT PRIMARY KEY,
    window_ends INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    strikes INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_push_pair_limits_updated ON push_pair_limits(updated_at);
"#;

pub const RUNTIME_SCHEMA: &str = r#"
  CREATE INDEX IF NOT EXISTS idx_messages_agent_day ON messages(agent,at);
  CREATE TABLE IF NOT EXISTS review_progress(session TEXT PRIMARY KEY, users INTEGER DEFAULT 0, tools INTEGER DEFAULT 0,
    tokens INTEGER DEFAULT 0, completed INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS review_pending(session TEXT NOT NULL, last_id INTEGER NOT NULL, reason TEXT NOT NULL,
    writes TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(session,last_id));
  CREATE INDEX IF NOT EXISTS idx_review_users ON messages(agent,id) WHERE role='user' AND coalesce(name,'')='';
  CREATE TABLE IF NOT EXISTS model_outages(profile TEXT PRIMARY KEY, probe_at INTEGER NOT NULL, notice TEXT);
  CREATE TABLE IF NOT EXISTS collector_deadlines(job TEXT PRIMARY KEY, interval_ms INTEGER NOT NULL, due INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS server_days(day INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS journal_progress(id INTEGER PRIMARY KEY CHECK(id=1), next_day INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER);
"#;

/// Per-model input modalities: 1 true, 0 false, NULL unknown; keyed by `provider/model`.
pub const MODEL_CAPABILITIES_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS model_capabilities(
    ref TEXT PRIMARY KEY,
    vision INTEGER,
    audio INTEGER,
    video INTEGER,
    documents INTEGER,
    source TEXT NOT NULL DEFAULT 'catalog',
    updated_at TEXT NOT NULL
  );
"#;

/// Creates the push and pairing tables on a standalone connection, as the in-memory store does.
pub fn push_schema(db: &rusqlite::Connection) -> rusqlite::Result<()> {
    db.execute_batch(PUSH_SCHEMA)?;
    db.execute_batch(PAIR_LIMITS_SCHEMA)?;
    Ok(())
}
