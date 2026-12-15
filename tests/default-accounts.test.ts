import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../lib/server/sqlite";
import { hashPassword, verifyPassword } from "../lib/server/password";
import { seedDefaultAccounts, type DefaultAccount } from "../lib/server/default-accounts";

const accounts: DefaultAccount[] = [
  { username: "admin", displayName: "مدیر سامانه", password: "123456789", role: "admin" },
  { username: "teacher", displayName: "معلم نمونه", password: "123456789", role: "teacher" },
  { username: "knowledge", displayName: "پایگاه دانش", password: "123456789", role: "knowledge" },
];

function createDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'teacher', 'knowledge')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE workspaces (user_id TEXT PRIMARY KEY REFERENCES users(id), data_json TEXT NOT NULL);
  `);
  return db;
}

test("server and EXE seed the same three accounts with independent roles and default credentials", () => {
  const db = createDb();
  const seeded = seedDefaultAccounts(db, accounts);
  assert.deepEqual(seeded.createdUsernames, ["admin", "teacher", "knowledge"]);
  const users = db.prepare("SELECT username, role, password_hash FROM users ORDER BY username").all() as Array<{ username: string; role: string; password_hash: string }>;
  assert.deepEqual(users.map(({ username, role }) => [username, role]), [
    ["admin", "admin"],
    ["knowledge", "knowledge"],
    ["teacher", "teacher"],
  ]);
  for (const user of users) assert.equal(verifyPassword("123456789", user.password_hash), true, `${user.username} has its own usable login hash`);
  assert.equal(seedDefaultAccounts(db, accounts).createdUsernames.length, 0, "restart must not create duplicates or overwrite accounts");
  db.close();
});

test("a legacy EXE knowledge teacher is renamed without changing its id, password, or workspace", () => {
  const db = createDb();
  db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)`)
    .run("old-teacher-id", "knowledge", "Teacher", hashPassword("MyTeacherPass2026"), "teacher", new Date().toISOString());
  db.prepare("INSERT INTO workspaces (user_id, data_json) VALUES (?, ?)").run("old-teacher-id", "saved-exams");

  const result = seedDefaultAccounts(db, accounts, { migrateLegacyKnowledgeTeacher: true });
  assert.equal(result.migratedLegacyTeacher, true);
  assert.equal(result.preservedLegacyTeacherAs, undefined);
  const migrated = db.prepare("SELECT id, username, role, password_hash FROM users WHERE id = ?").get("old-teacher-id") as { id: string; username: string; role: string; password_hash: string };
  assert.deepEqual([migrated.id, migrated.username, migrated.role], ["old-teacher-id", "teacher", "teacher"]);
  assert.equal(verifyPassword("MyTeacherPass2026", migrated.password_hash), true);
  assert.equal(db.prepare("SELECT data_json FROM workspaces WHERE user_id = ?").get("old-teacher-id")?.data_json, "saved-exams");
  assert.equal(db.prepare("SELECT role FROM users WHERE username = ?").get("knowledge")?.role, "knowledge");
  db.close();
});

test("a pre-existing teacher login is preserved while the old EXE teacher is moved aside", () => {
  const db = createDb();
  const insert = db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)`);
  insert.run("old-teacher-id", "knowledge", "Old teacher", hashPassword("OldTeacherPass2026"), "teacher", new Date().toISOString());
  insert.run("current-teacher-id", "teacher", "Current teacher", hashPassword("CurrentTeacher2026"), "teacher", new Date().toISOString());

  const result = seedDefaultAccounts(db, accounts, { migrateLegacyKnowledgeTeacher: true });
  assert.equal(result.preservedLegacyTeacherAs, "teacher-legacy");
  assert.deepEqual(
    db.prepare("SELECT id, username, role FROM users ORDER BY username").all().map((user: any) => [user.id, user.username, user.role]),
    [
      ["old-teacher-id", "teacher-legacy", "teacher"],
      ["current-teacher-id", "teacher", "teacher"],
      [db.prepare("SELECT id FROM users WHERE username = 'knowledge'").get()?.id, "knowledge", "knowledge"],
      [db.prepare("SELECT id FROM users WHERE username = 'admin'").get()?.id, "admin", "admin"],
    ].sort((left, right) => String(left[1]).localeCompare(String(right[1]))),
  );
  db.close();
});

test("duplicate or blank seed usernames fail clearly instead of silently dropping a role", () => {
  const db = createDb();
  const duplicate = [...accounts, { username: "Knowledge", displayName: "duplicate", password: "123456789", role: "teacher" as const }];
  assert.throws(() => seedDefaultAccounts(db, duplicate), /باید یکتا باشند/);
  assert.throws(() => seedDefaultAccounts(db, accounts.map((account, index) => index === 2 ? { ...account, username: " " } : account)), /خالی است/);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count, 0, "validate the full set before inserting any account");
  db.close();
});
