import type { DatabaseConnection } from "./sqlite";

/**
 * Replace every legacy `reviewer` role with `knowledge`, never with the more privileged `teacher`.
 *
 * SQLite does not alter a CHECK constraint in place. Rebuild only the users table, with foreign
 * keys disabled outside the transaction; dependent tables continue to reference the same `users`
 * table name and keep their rows. Every account keeps its id, password, session, and linked data;
 * no legacy reviewer is granted access to a teacher workspace by migration.
 */
export function migrateLegacyReviewerRole(database: DatabaseConnection): boolean {
  const schema = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get() as
    | { sql?: string }
    | undefined;
  const sql = String(schema?.sql || "").toLowerCase();
  const allowsKnowledge = sql.includes("'knowledge'");
  const allowsReviewer = sql.includes("'reviewer'");

  if (allowsKnowledge && !allowsReviewer) return false;
  if (!allowsReviewer) return false;

  database.pragma("foreign_keys = OFF");
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(`
        CREATE TABLE users_role_migration (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('admin', 'teacher', 'knowledge')),
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          last_login_at TEXT
        );
        INSERT INTO users_role_migration (id, username, display_name, password_hash, role, active, created_at, last_login_at)
          SELECT id, username, display_name, password_hash,
            CASE WHEN role = 'reviewer' THEN 'knowledge' ELSE role END,
            active, created_at, last_login_at
          FROM users;
        DROP TABLE users;
        ALTER TABLE users_role_migration RENAME TO users;
      `);
      database.exec("COMMIT");
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch { /* preserve the migration error */ }
      throw error;
    }
  } finally {
    database.pragma("foreign_keys = ON");
  }

  const violations = database.prepare("PRAGMA foreign_key_check").all();
  if (violations.length) {
    throw new Error(`مهاجرت نقش‌های کاربران انجام شد اما ${violations.length} پیوند پایگاه‌داده معتبر نماند.`);
  }
  return true;
}
