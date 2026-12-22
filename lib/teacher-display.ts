import type { AuditEntry, GradingResult } from "./types";

/**
 * Old audit rows may contain a provider/model identifier in their details. Keep the
 * useful timeline action and time, but never repeat implementation details in the
 * teacher-facing history or downloads.
 */
export function teacherVisibleAuditEntry(entry: AuditEntry): AuditEntry {
  if (entry.actor === "ai") {
    return { ...entry, details: "نتیجهٔ تصحیح ثبت شد و برای بازبینی آماده است." };
  }
  if (entry.actor === "system") {
    const wasCancelled = /لغو|توقف/.test(entry.action);
    return {
      ...entry,
      details: wasCancelled
        ? "تصحیح به درخواست معلم متوقف شد."
        : "اجرای تصحیح کامل نشد؛ در صورت تکرار با مدیر سامانه هماهنگ کنید.",
    };
  }
  return entry;
}

/** Provider identifiers are retained in server-side diagnostics, not teacher exports. */
export function teacherVisibleGradingResult(result: GradingResult): Omit<GradingResult, "provider" | "model" | "verificationModel"> {
  const { provider: _provider, model: _model, verificationModel: _verificationModel, ...visibleResult } = result;
  return visibleResult;
}
