import { hashPassword, verifyPassword } from "./password";
import type { DatabaseConnection } from "./sqlite";

/**
 * Move only the old Windows .exe's published default admin password to the current default.
 *
 * The launcher opts into this with NOMREH_ADMIN_MIGRATE_FROM_PASSWORD. A deliberately chosen
 * password is never changed: we update only when the stored hash still verifies against the
 * known old default, and invalidate that account's sessions after the change.
 */
export function migrateLegacyAdminPassword(
  database: DatabaseConnection,
  input: { username: string; fromPassword: string; toPassword: string },
): boolean {
  if (!input.fromPassword || input.fromPassword === input.toPassword) return false;
  const admin = database.prepare("SELECT id, password_hash FROM users WHERE username = ? AND role = 'admin'").get(input.username) as
    | { id: string; password_hash: string }
    | undefined;
  if (!admin || !verifyPassword(input.fromPassword, admin.password_hash)) return false;
  database.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(input.toPassword), admin.id);
  database.prepare("DELETE FROM sessions WHERE user_id = ?").run(admin.id);
  return true;
}
