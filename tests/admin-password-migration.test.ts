import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../lib/server/sqlite";
import { hashPassword, verifyPassword } from "../lib/server/password";
import { migrateLegacyAdminPassword } from "../lib/server/admin-password-migration";

function createDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL
    );
  `);
  return db;
}

test("the EXE migration changes only the old default admin password and expires its sessions", () => {
  const db = createDb();
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)")
    .run("admin-id", "admin", hashPassword("Admin@1405"), "admin");
  db.prepare("INSERT INTO sessions (id, user_id) VALUES (?, ?)").run("session-id", "admin-id");

  assert.equal(migrateLegacyAdminPassword(db, {
    username: "admin",
    fromPassword: "Admin@1405",
    toPassword: "123456789",
  }), true);
  const admin = db.prepare("SELECT password_hash FROM users WHERE id = ?").get("admin-id") as { password_hash: string };
  assert.equal(verifyPassword("123456789", admin.password_hash), true);
  assert.equal(verifyPassword("Admin@1405", admin.password_hash), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?").get("admin-id")?.count, 0);

  // Re-running on startup is harmless and cannot keep resetting a password the user later changes.
  assert.equal(migrateLegacyAdminPassword(db, {
    username: "admin",
    fromPassword: "Admin@1405",
    toPassword: "123456789",
  }), false);
  db.close();
});

test("the EXE migration preserves a customized admin password", () => {
  const db = createDb();
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)")
    .run("admin-id", "admin", hashPassword("MyOwnPass2026"), "admin");
  db.prepare("INSERT INTO sessions (id, user_id) VALUES (?, ?)").run("session-id", "admin-id");

  assert.equal(migrateLegacyAdminPassword(db, {
    username: "admin",
    fromPassword: "Admin@1405",
    toPassword: "123456789",
  }), false);
  const admin = db.prepare("SELECT password_hash FROM users WHERE id = ?").get("admin-id") as { password_hash: string };
  assert.equal(verifyPassword("MyOwnPass2026", admin.password_hash), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?").get("admin-id")?.count, 1);
  db.close();
});
