-- kou.db as release 0.21.0 creates it, with synthetic rows. Never edit it.
CREATE TABLE messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
    name TEXT, at TEXT NOT NULL, raw TEXT
  );
CREATE INDEX idx_messages_agent ON messages(agent);
CREATE TABLE meta(
    agent TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0
  );
CREATE TABLE summaries(agent TEXT PRIMARY KEY, body TEXT NOT NULL DEFAULT '');
CREATE TABLE events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
  );
CREATE TABLE notices(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL DEFAULT ''
  );
CREATE INDEX idx_notices_agent ON notices(agent);
CREATE TABLE pending_subagent_results(
    agent TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, ok INTEGER NOT NULL,
    PRIMARY KEY (agent, id, at)
  );
CREATE TABLE sessions(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_at TEXT NOT NULL,
    model_profile TEXT NOT NULL DEFAULT ''
  );
CREATE TABLE sets(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
CREATE TABLE set_tags(
    set_id INTEGER NOT NULL,
    tag TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (set_id, tag),
    FOREIGN KEY (set_id) REFERENCES sets(id) ON DELETE CASCADE
  );
CREATE TABLE records(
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
CREATE INDEX idx_records_set ON records(set_id);
CREATE TABLE record_tags(
    record_id INTEGER NOT NULL,
    tag TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (record_id, tag),
    FOREIGN KEY (record_id) REFERENCES records(id) ON DELETE CASCADE
  );
CREATE TABLE record_links(
    from_id INTEGER NOT NULL,
    to_id INTEGER NOT NULL,
    type TEXT NOT NULL COLLATE NOCASE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (from_id, to_id, type),
    FOREIGN KEY (from_id) REFERENCES records(id) ON DELETE CASCADE,
    FOREIGN KEY (to_id) REFERENCES records(id) ON DELETE CASCADE
  );
CREATE TABLE notification_inboxes (
    id TEXT PRIMARY KEY, cursor TEXT, last_polled_at TEXT, last_collection_error TEXT
  );
CREATE TABLE notification_cases (
    id TEXT PRIMARY KEY, inbox TEXT NOT NULL, thread_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0, changed_at INTEGER NOT NULL,
    opened_at INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL DEFAULT 0,
    dispatched INTEGER NOT NULL DEFAULT 0, resolution TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
CREATE UNIQUE INDEX idx_open_notification_thread
    ON notification_cases(inbox, thread_id) WHERE resolution IS NULL;
CREATE INDEX idx_open_notification_cases
    ON notification_cases(inbox, changed_at) WHERE resolution IS NULL;
CREATE TABLE notification_events (
    inbox TEXT NOT NULL, id TEXT NOT NULL, case_id TEXT NOT NULL,
    at TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(inbox, id)
  );
CREATE INDEX idx_notification_case_events ON notification_events(case_id);
CREATE TABLE push_devices(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    public_key TEXT,
    created_at INTEGER NOT NULL,
    last_seen INTEGER,
    revoked_at INTEGER
  );
CREATE INDEX idx_push_devices_token ON push_devices(token_hash);
CREATE TABLE push_codes(
    code TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
CREATE TABLE agent_sessions(
      id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'idle',
      created_at TEXT NOT NULL, last_used_at TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT ''
    , owner TEXT NOT NULL DEFAULT '', goal TEXT NOT NULL DEFAULT '', profile TEXT NOT NULL DEFAULT '', closed_at TEXT);
CREATE TABLE subagent_runs(
      session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL
    );
CREATE TABLE turn_checkpoints(
      session_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, owner TEXT NOT NULL,
      state TEXT NOT NULL, updated_at TEXT NOT NULL
    );
CREATE TABLE routine_sessions(
      id TEXT PRIMARY KEY, job TEXT NOT NULL, state TEXT NOT NULL, active INTEGER NOT NULL
    );
CREATE INDEX idx_routine_active ON routine_sessions(job, active);
CREATE INDEX idx_routine_pending ON routine_sessions(active) WHERE active = 1;
CREATE INDEX idx_routine_case ON routine_sessions(
      job, json_extract(state, '$.notification.id'), json_extract(state, '$.notification.revision')
    ) WHERE json_extract(state, '$.notification.id') IS NOT NULL;
CREATE INDEX idx_active_agents ON agent_sessions(last_used_at) WHERE closed_at IS NULL;
CREATE TABLE routine_executions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      ok INTEGER NOT NULL,
      result TEXT,
      summary TEXT,
      failure_kind TEXT,
      error TEXT,
      skip_reason TEXT,
      next_run_at TEXT,
      scheduled_at TEXT,
      session_id TEXT
    );
CREATE INDEX idx_routine_executions_started ON routine_executions(started_at, id);
CREATE INDEX idx_routine_executions_job_started ON routine_executions(job, started_at, id);
CREATE INDEX idx_routine_executions_ended ON routine_executions(ended_at, id);
CREATE TABLE push_pair_limits(
    key_hash TEXT PRIMARY KEY,
    window_ends INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    strikes INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE INDEX idx_push_pair_limits_updated ON push_pair_limits(updated_at);
CREATE INDEX idx_messages_agent_day ON messages(agent,at);
CREATE TABLE review_progress(session TEXT PRIMARY KEY, users INTEGER DEFAULT 0, tools INTEGER DEFAULT 0,
    tokens INTEGER DEFAULT 0, completed INTEGER DEFAULT 0);
CREATE TABLE review_pending(session TEXT NOT NULL, last_id INTEGER NOT NULL, reason TEXT NOT NULL,
    writes TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(session,last_id));
CREATE INDEX idx_review_users ON messages(agent,id) WHERE role='user' AND coalesce(name,'')='';
CREATE TABLE model_outages(profile TEXT PRIMARY KEY, probe_at INTEGER NOT NULL, notice TEXT);
CREATE TABLE collector_deadlines(job TEXT PRIMARY KEY, interval_ms INTEGER NOT NULL, due INTEGER NOT NULL);
CREATE TABLE server_days(day INTEGER PRIMARY KEY);
CREATE TABLE journal_progress(id INTEGER PRIMARY KEY CHECK(id=1), next_day INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER);
CREATE TABLE pending_one_shots(version TEXT PRIMARY KEY, execution TEXT);
CREATE TABLE turn_checkpoint_media(
      session_id TEXT NOT NULL REFERENCES turn_checkpoints(session_id) ON DELETE CASCADE,
      hash TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(session_id, hash));
CREATE TABLE model_capabilities(
    ref TEXT PRIMARY KEY,
    vision INTEGER,
    audio INTEGER,
    video INTEGER,
    documents INTEGER,
    source TEXT NOT NULL DEFAULT 'catalog',
    updated_at TEXT NOT NULL
  , context_window INTEGER);
CREATE TABLE setup(finished_at TEXT NOT NULL);
CREATE TABLE routine_script_failures(job TEXT PRIMARY KEY, version TEXT NOT NULL, woken INTEGER NOT NULL);
INSERT INTO messages(agent, role, content, at) VALUES('main', 'user', 'Remind me to call at noon', '2026-12-22T12:00:00.000Z'), ('main', 'assistant', 'Done', '2026-12-22T12:00:00.000Z');
INSERT INTO sessions(id, name, is_default, created_at, last_at, model_profile) VALUES('main', 'Personal', 1, '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z', 'default');
INSERT INTO sets(name, created_at, updated_at) VALUES('people', '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z');
INSERT INTO records(set_id, identifier, title, created_at, updated_at) VALUES(1, 'person-1', 'Example person', '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z');
INSERT INTO agent_sessions(id, created_at, last_used_at) VALUES('agent-1', '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z');
INSERT INTO routine_sessions(id, job, state, active) VALUES('run-1', 'morning', '{}', 1);
INSERT INTO push_devices(id, name, token_hash, created_at) VALUES('device-1', 'phone', 'synthetic-hash', 1);
INSERT INTO setup(finished_at) VALUES('2026-12-27T12:00:00.000Z');
INSERT INTO model_capabilities(ref, vision, updated_at, context_window) VALUES('example/model', 1, '2026-12-27T12:00:00.000Z', 128000);
INSERT INTO routine_script_failures(job, version, woken) VALUES('morning', 'synthetic-version', 1);
PRAGMA user_version = 12;
