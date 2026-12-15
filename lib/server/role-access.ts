import type { UserRole } from "../types";

/** A teacher owns a workspace; the knowledge account is intentionally not a workspace account. */
export function canUseWorkspace(role: UserRole): boolean {
  return role === "teacher";
}

/** The administrator and the dedicated knowledge account may open the handwriting knowledge base. */
export function canUseKnowledge(role: UserRole): boolean {
  return role === "admin" || role === "knowledge";
}

/** Send each seeded role to its own first page after authentication. */
export function landingPathForRole(role: UserRole): string {
  if (role === "admin") return "/admin";
  if (role === "knowledge") return "/knowledge";
  return "/";
}
