// Data migrations: an old database upgrades by itself on open, keeps its rows, leaves a backup
// and rolls back a failing migration so the previous version can still run.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rollbackPending } from "../../scripts/serve.mjs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withDir } from "../testing/toolkit.js";
import { withDb } from "../session/store.js";
import { ensureMigrations, MIGRATIONS, type Migration } from "./migrations.js";

const userVersion = (db: DatabaseSync): number => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const valueIn = (db: DatabaseSync, table: string): string => (db.prepare(`SELECT value FROM ${table}`).get() as { value: string }).value;

const releases = new URL("../testing/fixtures/", import.meta.url);
const tablesOf = (db: DatabaseSync): string[] => (db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
).all() as { name: string }[]).map((row) => row.name);
const shapeOf = (db: DatabaseSync): unknown => ({
  tables: tablesOf(db).map((table) => [table, db.prepare(
    'SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY name',
  ).all(table)]),
  indexes: db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").all(),
});
const rowsOf = (db: DatabaseSync, tables: string[]): unknown => tables.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all().length]);

describe("data migrations", () => {
  for (const fixture of readdirSync(releases).filter((name) => /^release-.*\.sql$/.test(name))) {
    it(`upgrades ${fixture} to the shape of a clean installation without losing rows`, async () => {
      await withDir("kou-release-", async (dir) => {
        const db = new DatabaseSync(join(dir, "kou.db"));
        const clean = new DatabaseSync(":memory:");
        try {
          db.exec(readFileSync(new URL(fixture, releases), "utf8"));
          const tables = tablesOf(db);
          const before = rowsOf(db, tables);
          ensureMigrations(db, join(dir, "kou.db"));
          ensureMigrations(clean, join(dir, "clean", "kou.db"));
          assert.deepEqual(rowsOf(db, tables), before);
          assert.deepEqual(shapeOf(db), shapeOf(clean));
          assert.deepEqual(ensureMigrations(db, join(dir, "kou.db")).applied, []);
        } finally {
          db.close();
          clean.close();
        }
      });
    });
  }

  it("restores the prior schema and rows when a migrated server fails to boot", async () => {
    await withDir("kou-rollback-schema-", async dir => {
      const file = join(dir, "kou.db");
      const marker = join(dir, "update", "pending.json");
      mkdirSync(join(dir, "update"));
      const pending = {
        kind: "app-dir", appRoot: dir, version: "2.0.0", items: [],
        backupDir: join(dir, "backup"), stageDir: join(dir, "stage"),
      };
      writeFileSync(marker, JSON.stringify(pending));
      const db = new DatabaseSync(file);
      try {
        db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=1; CREATE TABLE original(value TEXT); INSERT INTO original VALUES ('before')");
        ensureMigrations(db, file, [{ version: 2, name: "replace", up: connection => connection.exec("DROP TABLE original") }]);
        assert.equal(userVersion(db), 2);
      } finally {
        db.close();
      }
      const saved = readFileSync(marker, "utf8");
      writeFileSync(marker, JSON.stringify({ ...pending, databaseBackup: "../kou.db" }));
      assert.throws(() => rollbackPending(dir), /rollback failed/);
      assert.ok(existsSync(marker));
      writeFileSync(marker, saved);
      for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(file + suffix, "stale");
      assert.equal(rollbackPending(dir, true), true);
      assert.equal(rollbackPending(dir), false);
      assert.deepEqual(readdirSync(dir).filter(name => name.startsWith("kou.db")), ["kou.db"]);
      const restored = new DatabaseSync(file);
      try {
        assert.equal(userVersion(restored), 1);
        assert.equal(valueIn(restored, "original"), "before");
      } finally {
        restored.close();
      }
    });
  });

  it("upgrades an old database on open, keeps its rows and leaves a backup", async () => {
    await withDir("kou-migrate-", async (dir) => {
      const file = join(dir, "kou.db");
      const old = new DatabaseSync(file);
      old.exec(`
        CREATE TABLE messages(
          id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, role TEXT NOT NULL,
          content TEXT NOT NULL, name TEXT, at TEXT NOT NULL
        );
        INSERT INTO messages(agent, role, content, at) VALUES('kou', 'user', 'hola', '2025-01-01');
      `);
      old.close();
      const rows = withDb(dir, (db) =>
        (db.prepare("SELECT content, raw FROM messages").all() as Array<{ content: string; raw: unknown }>)
          .map((row) => ({ content: row.content, raw: row.raw })),
      );
      assert.deepEqual(rows, [{ content: "hola", raw: null }]);
      const db = new DatabaseSync(file);
      assert.equal(userVersion(db), MIGRATIONS.at(-1)?.version);
      db.close();
      const backups = readdirSync(join(dir, "backups"));
      assert.equal(backups.length, 1);
      const backup = new DatabaseSync(join(dir, "backups", backups[0]!));
      assert.equal((backup.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n, 1);
      backup.close();
      withDb(dir, () => {});
      assert.equal(readdirSync(join(dir, "backups")).length, 1, "nothing pending means no new backup");
    });
  });

  it("upgrades a partially initialized v2 installation and preserves pending notifications", async () => {
    await withDir("kou-migrate-v2-", async (dir) => {
      const file = join(dir, "kou.db");
      const old = new DatabaseSync(file);
      try {
        old.exec(`CREATE TABLE notification_cases(
          id TEXT PRIMARY KEY, inbox TEXT, thread_id TEXT, revision INTEGER,
          changed_at INTEGER, dispatched INTEGER, resolution TEXT
        );
        INSERT INTO notification_cases VALUES ('pending','inbox','thread',1,123,0,NULL);`);
        ensureMigrations(old, file, MIGRATIONS.slice(0, 2));
      } finally {
        old.close();
      }
      for (let restart = 0; restart < 2; restart++) {
        withDb(dir, (db) => {
          const row = db.prepare("SELECT * FROM notification_cases WHERE id = 'pending'").get()!;
          assert.deepEqual([row.opened_at, row.due_at, row.attempts, row.next_attempt_at, row.last_error], [123, 123, 0, 0, null]);
          assert.equal(db.prepare("SELECT id FROM agent_sessions WHERE closed_at IS NULL").get(), undefined);
        });
      }
    });
  });

  it("rolls back a failing migration, stays at the old version and applies a fixed one later", async () => {
    await withDir("kou-migrate-fail-", async (dir) => {
      const file = join(dir, "kou.db");
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE keep(id INTEGER PRIMARY KEY, value TEXT NOT NULL); INSERT INTO keep(value) VALUES('vivo');");
      const baseline: Migration = { version: 1, name: "baseline", up: (conn) => conn.exec("CREATE TABLE added(id INTEGER)") };
      const broken: Migration[] = [
        baseline,
        { version: 2, name: "broken", up: (conn) => { conn.exec("UPDATE keep SET value = 'roto'"); throw new Error("boom"); } },
      ];
      assert.throws(() => ensureMigrations(db, file, broken), /Migration 2 \(broken\) failed: boom/);
      assert.equal(userVersion(db), 0);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'added'").get(), undefined);
      assert.equal(valueIn(db, "keep"), "vivo");
      assert.ok(readdirSync(join(dir, "backups")).length >= 1);
      const result = ensureMigrations(db, file, [
        baseline,
        { version: 2, name: "fixed", up: (conn) => { conn.exec("UPDATE keep SET value = 'nuevo'"); } },
      ]);
      assert.deepEqual(result.applied, [1, 2]);
      assert.equal(valueIn(db, "keep"), "nuevo");
      db.close();
    });
  });

  it("refuses a database written by a newer version", async () => {
    await withDir("kou-migrate-newer-", async (dir) => {
      const file = join(dir, "kou.db");
      const db = new DatabaseSync(file);
      db.exec("PRAGMA user_version = 99");
      assert.throws(() => ensureMigrations(db, file), /newer than this build supports/);
      db.close();
    });
  });

  it("upgrades a database already at v5 that lacks newer tables", async () => {
    await withDir("kou-migrate-v5-", async (dir) => {
      const file = join(dir, "kou.db");
      const old = new DatabaseSync(file);
      old.exec(`
        PRAGMA user_version = 5;
        CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, role TEXT NOT NULL,
          content TEXT NOT NULL, name TEXT, at TEXT NOT NULL);
        INSERT INTO messages(agent, role, content, at) VALUES('kou', 'user', 'hola', '2025-01-01');
      `);
      old.close();
      const db = new DatabaseSync(file);
      try {
        const first = ensureMigrations(db, file);
        assert.ok(first.applied.includes(6));
        assert.equal(userVersion(db), MIGRATIONS.at(-1)?.version);
        for (const table of ["sets", "records", "review_progress", "review_pending", "server_days"]) {
          assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
        }
        db.prepare("INSERT INTO sets(name,created_at,updated_at) VALUES('personas','t','t')").run();
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_review_users'").get());
        db.prepare("INSERT INTO review_pending(session,last_id,reason) VALUES('s',1,'manual')").run();
        assert.equal((db.prepare("SELECT count(*) AS n FROM messages").get() as { n: number }).n, 1);
        assert.deepEqual(ensureMigrations(db, file).applied, []);
      } finally {
        db.close();
      }
    });
  });
});
