import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureMigrations } from "./migrations.js";

export function openDb(dataDir: string): DatabaseSync {
  mkdirSync(resolve(dataDir), { recursive: true });
  const file = join(resolve(dataDir), "kou.db");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
    ensureMigrations(db, file);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function withDb<T>(dataDir: string, fn: (db: DatabaseSync) => T): T {
  const db = openDb(dataDir);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
