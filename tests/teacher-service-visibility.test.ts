import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { teacherVisibleAuditEntry, teacherVisibleGradingResult } from "../lib/teacher-display";
import type { AuditEntry, GradingResult } from "../lib/types";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

const knownProviderOrModel = /\b(?:Kaya|Gemini|OpenAI|DeepSeek|Qwen|MiniMax|Mistral|Z\.AI|OpenRouter|GapGPT|Gemma|Tinker)\b|google\/|glm-[0-9]|gpt-[0-9]/i;

test("teacher workspace has no provider/model status cards or names", () => {
  const shell = read("components/app-shell.tsx");
  const settings = read("components/settings-page.tsx");
  const grading = read("components/grading/grading-wizard.tsx");
  const review = read("components/review/review-workspace.tsx");
  const help = read("components/help-page.tsx");

  assert.doesNotMatch(shell, /title="وضعیت سرویس تصحیح"|: \(\s*<span className=\{`connection-pill/);
  assert.doesNotMatch(settings, /providerStatus|providerLabel|سرویس هوش مصنوعی|کلید سراسری API/);
  assert.doesNotMatch(grading, /providerLabel|result\.model|api-run-card|سرویس تصحیح|اتصال مدل/);
  assert.doesNotMatch(review, /currentResult\.(?:provider|model|verificationModel)|audit-model-card/);
  assert.doesNotMatch(help, knownProviderOrModel);
});

test("legacy AI and system audit details are hidden from teacher history", () => {
  const aiEntry: AuditEntry = {
    id: "audit-ai",
    at: "2026-11-05T00:00:00.000Z",
    actor: "ai",
    action: "تصحیح اولیه",
    details: "google/gemini-3.5-flash-lite · ۶ سؤال · ۲ هشدار",
  };
  const systemEntry: AuditEntry = {
    ...aiEntry,
    id: "audit-error",
    actor: "system",
    action: "خطای تصحیح",
    details: "Kaya rejected google/gemini-3.5-flash-lite",
  };

  assert.match(teacherVisibleAuditEntry(aiEntry).details, /نتیجهٔ تصحیح ثبت شد/);
  assert.doesNotMatch(teacherVisibleAuditEntry(aiEntry).details, knownProviderOrModel);
  assert.match(teacherVisibleAuditEntry(systemEntry).details, /مدیر سامانه/);
  assert.doesNotMatch(teacherVisibleAuditEntry(systemEntry).details, knownProviderOrModel);
});

test("teacher JSON export omits provider and model identifiers", () => {
  const result = {
    provider: "openrouter",
    model: "google/gemini-3.5-flash-lite",
    verificationModel: "google/gemini-3.5-flash",
  } as GradingResult;
  const exported = teacherVisibleGradingResult(result) as Record<string, unknown>;

  assert.equal("provider" in exported, false);
  assert.equal("model" in exported, false);
  assert.equal("verificationModel" in exported, false);
  assert.deepEqual(exported, {});
});

test("teacher downloads use sanitized result and audit helpers", () => {
  const exporter = read("lib/export.ts");
  assert.match(exporter, /teacherVisibleGradingResult\(submission\.result\)/);
  assert.match(exporter, /submission\.audit\.map\(teacherVisibleAuditEntry\)/);
  assert.doesNotMatch(exporter, /result: submission\.result,/);
});
