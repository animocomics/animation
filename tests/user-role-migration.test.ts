import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../lib/server/sqlite";
import { migrateLegacyReviewerRole } from "../lib/server/user-role-migration";
import { canUseKnowledge, canUseWorkspace } from "../lib/server/role-access";

function legacyDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'teacher', 'reviewer')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE workspaces (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data_json TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
    );
  `);
  const insert = db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
    VALUES (?, ?, ?, ?, ?, 1, '2026-01-01')`);
  insert.run("admin-id", "admin", "Admin", "hash-admin", "admin");
  insert.run("teacher-id", "teacher", "Teacher", "hash-teacher", "teacher");
  insert.run("knowledge-id", "knowledge", "Knowledge", "hash-knowledge", "reviewer");
  insert.run("other-id", "other-reviewer", "Other", "hash-other", "reviewer");
  db.prepare("INSERT INTO workspaces (user_id, data_json) VALUES (?, ?)").run("knowledge-id", "knowledge-workspace");
  db.prepare("INSERT INTO workspaces (user_id, data_json) VALUES (?, ?)").run("other-id", "other-workspace");
  db.prepare("INSERT INTO sessions (id, user_id) VALUES (?, ?)").run("knowledge-session", "knowledge-id");
  return db;
}

test("every legacy reviewer becomes knowledge-only, never teacher, without dropping user-owned rows", () => {
  const db = legacyDb();
  assert.equal(migrateLegacyReviewerRole(db), true);
  const users = db.prepare("SELECT id, username, role FROM users ORDER BY id").all() as Array<{ id: string; username: string; role: string }>;
  assert.deepEqual(users.map(({ username, role }) => [username, role]), [
    ["admin", "admin"],
    ["knowledge", "knowledge"],
    ["other-reviewer", "knowledge"],
    ["teacher", "teacher"],
  ]);
  assert.equal(db.prepare("SELECT data_json FROM workspaces WHERE user_id = ?").get("knowledge-id")?.data_json, "knowledge-workspace");
  assert.equal(db.prepare("SELECT data_json FROM workspaces WHERE user_id = ?").get("other-id")?.data_json, "other-workspace");
  assert.equal(db.prepare("SELECT user_id FROM sessions WHERE id = ?").get("knowledge-session")?.user_id, "knowledge-id");
  const migratedReviewer = db.prepare("SELECT role FROM users WHERE id = ?").get("other-id") as { role: "admin" | "teacher" | "knowledge" };
  assert.equal(canUseWorkspace(migratedReviewer.role), false, "a legacy reviewer must never gain teacher-workspace access");
  assert.equal(canUseKnowledge(migratedReviewer.role), true, "legacy reviewer access remains confined to the knowledge base");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
  assert.equal(migrateLegacyReviewerRole(db), false, "the migration is idempotent");
  db.close();
});

test("a partially migrated schema that allows both roles is rebuilt to remove reviewer too", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin', 'teacher', 'reviewer', 'knowledge')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  )`);
  db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
    VALUES ('old', 'old-reviewer', 'Old', 'kept-hash', 'reviewer', 1, '2026-01-01')`).run();

  assert.equal(migrateLegacyReviewerRole(db), true);
  const migrated = db.prepare("SELECT id, username, password_hash, role FROM users").get() as Record<string, string>;
  assert.deepEqual({ ...migrated }, {
    id: "old", username: "old-reviewer", password_hash: "kept-hash", role: "knowledge",
  });
  const schema = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get() as { sql: string }).sql;
  assert.match(schema, /'knowledge'/);
  assert.doesNotMatch(schema, /'reviewer'/);
  assert.equal(migrateLegacyReviewerRole(db), false, "the rebuilt schema is idempotent");
  db.close();
});

test("new databases already using the knowledge role need no rebuild", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin', 'teacher', 'knowledge')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  )`);
  assert.equal(migrateLegacyReviewerRole(db), false);
  assert.match((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get() as { sql: string }).sql, /'knowledge'/);
  db.close();
});
