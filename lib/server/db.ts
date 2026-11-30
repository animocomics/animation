import { randomUUID } from "crypto";
import { mkdirSync } from "fs";
import path from "path";
import { Database, type DatabaseConnection } from "./sqlite";
import { hashPassword } from "./password";

const dataDirectory = () => process.env.NOMREH_DATA_DIR || path.join(process.cwd(), "data");
mkdirSync(dataDirectory(), { recursive: true });

/**
 * The data directory, resolved on every use.
 *
 * It used to be a constant captured at import. Anything that changed
 * `NOMREH_DATA_DIR` afterwards — a test isolating itself, a tool pointing one run
 * elsewhere — kept writing to the directory the process started with, and the failure
 * looked like a store that had lost its rows.
 */
export const DATA_DIRECTORY = dataDirectory();
export const dataDirectoryPath = dataDirectory;

interface NomrehGlobal {
  __nomrehDatabase?: DatabaseConnection;
}
const globalStore = globalThis as typeof globalThis & NomrehGlobal;

function createDatabase(): DatabaseConnection {
  const database = new Database(path.join(DATA_DIRECTORY, "nomreh.db"));
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'teacher', 'reviewer')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS provider_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      encrypted_api_key TEXT NOT NULL,
      key_hint TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      updated_by TEXT REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      submission_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_jobs_user ON ai_jobs(user_id);
    CREATE INDEX IF NOT EXISTS idx_ai_jobs_created ON ai_jobs(created_at);
    -- What a paid reading actually read, so the next review can be held to it. Written after
    -- a successful grading, read by the review pass before it accepts any correction. The
    -- words, not the images: a few hundred bytes per sheet.
    CREATE TABLE IF NOT EXISTS reading_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      submission_id TEXT,
      exam_id TEXT,
      words_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reading_history_user ON reading_history(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_reading_history_submission ON reading_history(user_id, submission_id);
  `);
  // Kaya egress: the source address Kaya is allowed to see, and an optional host
  // override. One row, off by default, because a wrong source address on a shared
  // host would break every provider request.
  database.exec(`CREATE TABLE IF NOT EXISTS kaya_egress (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    bind_address TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    updated_by TEXT REFERENCES users(id)
  )`);

  const workspaceColumns = database.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>;
  if (!workspaceColumns.some((column) => column.name === "revision")) {
    database.exec("ALTER TABLE workspaces ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
  }
  // Remove the tables the bypass era left behind. On a host that upgraded from an
  // older build they still exist, and they contain a Shecan account key, an
  // update link and proxy share links — none of which anything reads any more, and
  // all of which are better off deleted than kept "just in case".
  for (const table of ["v2ray_configs", "v2ray_settings", "api_network_settings"]) {
    database.exec(`DROP TABLE IF EXISTS ${table}`);
  }

  database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date().toISOString());

  const userCount = database.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
  if (userCount.count === 0) {
    const now = new Date().toISOString();
    const seed = database.transaction(() => {
      database.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
        VALUES (?, ?, ?, ?, 'admin', 1, ?)`).run(
        randomUUID(),
        process.env.NOMREH_ADMIN_USERNAME || "admin",
        "مدیر سامانه",
        hashPassword(process.env.NOMREH_ADMIN_PASSWORD || "Admin@1405"),
        now,
      );
      database.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
        VALUES (?, ?, ?, ?, 'teacher', 1, ?)`).run(
        randomUUID(),
        process.env.NOMREH_TEACHER_USERNAME || "teacher",
        "معلم نمونه",
        hashPassword(process.env.NOMREH_TEACHER_PASSWORD || "Teacher@1405"),
        now,
      );
    });
    seed();
  }
  return database;
}

export function getDb(): DatabaseConnection {
  if (!globalStore.__nomrehDatabase) globalStore.__nomrehDatabase = createDatabase();
  return globalStore.__nomrehDatabase;
}

export function createId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}
