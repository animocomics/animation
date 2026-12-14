import { randomUUID } from "crypto";
import { mkdirSync } from "fs";
import path from "path";
import { Database, type DatabaseConnection } from "./sqlite";
import { hashPassword } from "./password";
import { migrateLegacyAdminPassword } from "./admin-password-migration";

/**
 * The starting passwords, in one place, because three things must agree about them: the seed below,
 * the login form's one-click demo buttons, and the install guide. `123456789` is what the operator
 * asked for on a fresh installation — it is not a secret, it is a first-run convenience, and the
 * panel shows the accounts openly so nobody has to guess.
 */
export const DEFAULT_PASSWORDS = {
  admin: process.env.NOMREH_ADMIN_PASSWORD || "123456789",
  teacher: process.env.NOMREH_TEACHER_PASSWORD || "123456789",
  reviewer: process.env.NOMREH_REVIEWER_PASSWORD || "123456789",
} as const;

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

  /*
   * The three accounts an installation starts with.
   *
   * The operator asked for `admin`, `teacher` and `knowledge` with one password, so that a teacher
   * who has never seen the panel can log in. Every value is read from the environment first: a
   * deployment that sets NOMREH_*_PASSWORD gets its own password, and the documented defaults apply
   * only where nothing was set.
   *
   * The third one is the `reviewer` role, not a second teacher. Reviewers read the handwriting
   * knowledge base and the grading queue but cannot add samples (app/api/kb/crawl) or open the
   * management pages. If all three accounts were teachers, `knowledge` would be a duplicate.
   *
   * Existing accounts are never overwritten: the loop only creates what is missing, which is also
   * how an installation upgraded from the two-account build gains `knowledge` without anyone
   * editing SQLite by hand.
   */
  const accounts = [
    { username: process.env.NOMREH_ADMIN_USERNAME || "admin", displayName: "مدیر سامانه", password: process.env.NOMREH_ADMIN_PASSWORD || DEFAULT_PASSWORDS.admin, role: "admin" },
    { username: process.env.NOMREH_TEACHER_USERNAME || "teacher", displayName: "معلم نمونه", password: process.env.NOMREH_TEACHER_PASSWORD || DEFAULT_PASSWORDS.teacher, role: "teacher" },
    { username: process.env.NOMREH_REVIEWER_USERNAME || "knowledge", displayName: "کارشناس پایگاه دانش", password: process.env.NOMREH_REVIEWER_PASSWORD || DEFAULT_PASSWORDS.reviewer, role: "reviewer" },
  ];
  const exists = database.prepare("SELECT id FROM users WHERE username = ?");
  const insert = database.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)`);
  const seed = database.transaction(() => {
    for (const account of accounts) {
      if (exists.get(account.username)) continue;
      insert.run(randomUUID(), account.username, account.displayName, hashPassword(account.password), account.role, new Date().toISOString());
    }
  });
  seed();
  const legacyAdminPassword = process.env.NOMREH_ADMIN_MIGRATE_FROM_PASSWORD || "";
  if (legacyAdminPassword) {
    const adminUsername = process.env.NOMREH_ADMIN_USERNAME || "admin";
    if (migrateLegacyAdminPassword(database, {
      username: adminUsername,
      fromPassword: legacyAdminPassword,
      toPassword: DEFAULT_PASSWORDS.admin,
    })) {
      console.info("Nomreh: migrated the legacy default administrator password; saved data and provider settings were kept.");
    }
    // This is an opt-in, one-time launcher migration, not a standing password reset policy.
    delete process.env.NOMREH_ADMIN_MIGRATE_FROM_PASSWORD;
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
