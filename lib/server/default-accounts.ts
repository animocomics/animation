import { randomUUID } from "crypto";
import type { UserRole } from "../types";
import type { DatabaseConnection } from "./sqlite";
import { hashPassword } from "./password";

export type DefaultAccount = {
  username: string;
  displayName: string;
  password: string;
  role: UserRole;
};

export type DefaultAccountSeedResult = {
  createdUsernames: string[];
  migratedLegacyTeacher: boolean;
  preservedLegacyTeacherAs?: string;
};

/**
 * Seed the same three first-run accounts for the server and the local executable.
 *
 * Never overwrite an existing password or user id. The one explicit migration is for the first
 * Windows EXE, which mistakenly named its teacher "knowledge"; it renames that same teacher to
 * "teacher" before creating the intended knowledge-only account. Since the id does not change,
 * workspaces, grades, sessions and every other user-owned row stay attached to that person.
 */
export function seedDefaultAccounts(
  database: DatabaseConnection,
  accounts: DefaultAccount[],
  options: { migrateLegacyKnowledgeTeacher?: boolean } = {},
): DefaultAccountSeedResult {
  const normalized = accounts.map((account) => ({ ...account, username: account.username.trim() }));
  const seen = new Map<string, string>();
  for (const account of normalized) {
    if (!account.username) throw new Error(`نام کاربری اولیهٔ نقش «${account.role}» خالی است.`);
    const key = account.username.toLowerCase();
    const previousRole = seen.get(key);
    if (previousRole) {
      throw new Error(
        `نام‌های کاربری حساب‌های اولیه باید یکتا باشند؛ نقش‌های «${previousRole}» و «${account.role}» هر دو «${account.username}» هستند. مقدارهای NOMREH_*_USERNAME را جدا کنید.`,
      );
    }
    seen.set(key, account.role);
  }

  const findUser = database.prepare("SELECT id, username, role FROM users WHERE username = ? COLLATE NOCASE");
  const exists = database.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE");
  const updateLegacy = database.prepare("UPDATE users SET username = ? WHERE id = ? AND role = 'teacher'");
  const insert = database.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)`);
  const createdUsernames: string[] = [];
  let migratedLegacyTeacher = false;
  let preservedLegacyTeacherAs: string | undefined;

  const seed = database.transaction(() => {
    if (options.migrateLegacyKnowledgeTeacher) {
      const teacher = normalized.find((account) => account.role === "teacher");
      const legacy = findUser.get("knowledge") as { id: string; username: string; role: UserRole } | undefined;
      if (teacher && legacy?.role === "teacher" && teacher.username.toLowerCase() !== "knowledge") {
        const target = findUser.get(teacher.username) as { id: string } | undefined;
        if (!target || target.id === legacy.id) {
          updateLegacy.run(teacher.username, legacy.id);
          migratedLegacyTeacher = true;
        } else {
          // Two real teacher accounts already exist. Keep both people's data, move the old EXE
          // account to a clearly named login, and free the canonical `knowledge` name for the KB account.
          const base = "teacher-legacy";
          let candidate = base;
          let suffix = 2;
          while (exists.get(candidate)) candidate = `${base}-${suffix++}`;
          updateLegacy.run(candidate, legacy.id);
          migratedLegacyTeacher = true;
          preservedLegacyTeacherAs = candidate;
        }
      }
    }

    for (const account of normalized) {
      if (exists.get(account.username)) continue;
      insert.run(randomUUID(), account.username, account.displayName, hashPassword(account.password), account.role, new Date().toISOString());
      createdUsernames.push(account.username);
    }
  });
  seed();
  return { createdUsernames, migratedLegacyTeacher, preservedLegacyTeacherAs };
}
