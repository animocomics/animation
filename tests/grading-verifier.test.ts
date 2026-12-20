import assert from "node:assert/strict";
import test from "node:test";
import {
  gradingAuditMissingQuestionIds,
  gradingAuditQuestionIds,
  selectGradingVerifier,
  shouldAuditWholeSheet,
  shouldRunGradingAudit,
  verificationDisagreementQuestionIds,
} from "../lib/server/grading-verifier";
import type { GradingResult, QuestionResult, ReviewFlag } from "../lib/types";

function question(overrides: Partial<QuestionResult> = {}): QuestionResult {
  return {
    questionId: "q1",
    transcript: "پاسخ دانش‌آموز",
    extractedAnswer: "پاسخ دانش‌آموز",
    score: 1,
    maxScore: 2,
    confidence: 0.9,
    needsReview: false,
    rationale: "شاهد در پاسخ دیده شد.",
    evidence: { page: 1, excerpt: "پاسخ دانش‌آموز" },
    criteria: [{ criterionId: "c1", score: 1, maxScore: 2, note: "شاهد" }],
    flags: [],
    ...overrides,
  };
}

function auditResult(questions: QuestionResult[], flags: ReviewFlag[] = []): Pick<GradingResult, "questions" | "flags"> {
  return { questions, flags };
}

test("Gemma remains the default verifier so a cheaper model is never silently replaced", () => {
  const google = { provider: "gemini" as const, model: "gemma-4-26b-a4b", apiKey: "primary-secret" };
  const router = { provider: "openrouter" as const, model: "google/gemma-4-26b-a4b:free", apiKey: "router-secret" };
  assert.equal(selectGradingVerifier(google, { NODE_ENV: "test" }), google);
  assert.equal(selectGradingVerifier(router, { NODE_ENV: "test" }), router);
});

test("a server may explicitly opt into a second model without changing provider or key", () => {
  const primary = { provider: "openrouter" as const, model: "google/gemma-4-26b-a4b:free", apiKey: "router-secret" };
  const verifier = selectGradingVerifier(primary, { NODE_ENV: "test", NOMREH_GRADING_VERIFIER_MODEL: "google/gemini-2.5-pro" });
  assert.deepEqual(verifier, { ...primary, model: "google/gemini-2.5-pro" });
});

test("non-Gemma models keep their configured second-pass behavior unless an override is set", () => {
  const primary = { provider: "gemini" as const, model: "gemini-3.8-flash", apiKey: "secret" };
  assert.equal(selectGradingVerifier(primary, { NODE_ENV: "test" }).model, primary.model);
  assert.equal(selectGradingVerifier(primary, { NODE_ENV: "test", NOMREH_GRADING_VERIFIER_MODEL: "gemini-3.1-pro-preview" }).model, "gemini-3.1-pro-preview");
  assert.equal(shouldAuditWholeSheet("precise", primary.model, "gemini-3.1-pro-preview"), true);
  assert.equal(shouldAuditWholeSheet("balanced", primary.model, "gemini-3.1-pro-preview"), false);
});

test("second calls are selective by mode; a low-quality warning alone does not buy another pass", () => {
  const settled = [question({ questionId: "q1" })];
  const poorImage = auditResult(settled, [{ id: "quality", type: "low_quality", severity: "warning", message: "کیفیت تصویر پایین" }]);
  const uncertainty = auditResult([question({ questionId: "q1", needsReview: true })], poorImage.flags);

  assert.equal(shouldRunGradingAudit("fast", uncertainty), false);
  assert.equal(shouldRunGradingAudit("balanced", uncertainty), false);
  assert.equal(shouldRunGradingAudit("precise", poorImage), false, "a crop cannot recreate pixels missing from a poor source image");
  assert.equal(shouldRunGradingAudit("precise", uncertainty), true, "an uncertain answer still gets a targeted reread");
  assert.equal(shouldRunGradingAudit("balanced", auditResult(settled, [{ id: "critical", type: "other", severity: "critical", message: "پاسخ بریده شد" }])), true);
  assert.equal(shouldRunGradingAudit("precise", poorImage, true), true, "an explicit whole-sheet verifier override remains opt-in");
});

test("selective verification only retries flagged questions unless a document-wide issue requires all", () => {
  const questions = [question({ questionId: "q1" }), question({ questionId: "q2", needsReview: true }), question({ questionId: "q3" })];
  const allIds = ["q1", "q2", "q3"];
  assert.deepEqual(gradingAuditQuestionIds(auditResult(questions, []), allIds), ["q2"]);
  assert.deepEqual(gradingAuditQuestionIds(auditResult(questions, [{ id: "f1", type: "grade_boundary", severity: "warning", message: "نزدیک مرز" }]), allIds), allIds);
  assert.deepEqual(
    gradingAuditQuestionIds(auditResult(questions, [{ id: "quality", type: "low_quality", severity: "warning", message: "وضوح پایین" }]), allIds),
    ["q2"],
    "a global quality flag must not fan a targeted recheck out to every question",
  );
  assert.deepEqual(gradingAuditQuestionIds(auditResult(questions, []), allIds, true), allIds);
});

test("a returned placeholder or incomplete rubric is not counted as a completed audit", () => {
  const completeBlank = question({
    questionId: "q3",
    transcript: "",
    extractedAnswer: "",
    score: 0,
    needsReview: true,
    rationale: "پاسخی روی این بخش نوشته نشده است.",
    criteria: [{ criterionId: "c1", score: 0, maxScore: 2, note: "پاسخی دیده نشد." }],
    flags: ["missing_answer"],
  });
  const emptyPlaceholder = question({
    questionId: "q2",
    transcript: "",
    extractedAnswer: "",
    score: 0,
    confidence: 0,
    needsReview: true,
    rationale: "",
    evidence: { page: null, excerpt: "" },
    criteria: [],
    flags: [],
  });
  const incompleteNoRubric = question({
    questionId: "q5",
    transcript: "",
    extractedAnswer: "",
    score: 0,
    confidence: 0,
    needsReview: true,
    rationale: "",
    evidence: { page: null, excerpt: "" },
    criteria: [],
    flags: [],
  });
  const missingCriteria = question({
    questionId: "q4",
    criteria: [{ criterionId: "c1", score: 1, maxScore: 2, note: "یک معیار برگشت." }],
  });

  assert.deepEqual(
    gradingAuditMissingQuestionIds(
      ["q1", "q2", "q3", "q4", "q5"],
      [{ questions: [question({ questionId: "q1" }), emptyPlaceholder, completeBlank, missingCriteria, incompleteNoRubric] }],
      { q1: ["c1"], q2: ["c1"], q3: ["c1"], q4: ["c1", "c2"], q5: [] },
    ),
    ["q2", "q4", "q5"],
  );
  assert.deepEqual(gradingAuditMissingQuestionIds(["q1"], [{ questions: [] }]), ["q1"]);
  assert.deepEqual(
    gradingAuditMissingQuestionIds(["q4"], [{ questions: [missingCriteria] }], { q4: ["c1", "c2"] }, ["q4"]),
    [],
    "the server may accept a one-criterion objective score it independently verified from the key",
  );
});

test("second-opinion disagreements include score, rubric and literal reading differences", () => {
  const first = auditResult([
    question({ questionId: "q1", transcript: "۱/۲" }),
    question({ questionId: "q2", score: 1, criteria: [{ criterionId: "c1", score: 1, maxScore: 2, note: "شاهد" }] }),
  ]);
  const second = auditResult([
    question({ questionId: "q1", transcript: "۱-۲" }),
    question({ questionId: "q2", score: 2, criteria: [{ criterionId: "c1", score: 2, maxScore: 2, note: "شاهد" }] }),
  ]);
  assert.deepEqual(verificationDisagreementQuestionIds(first, second), ["q1", "q2"]);
  assert.deepEqual(verificationDisagreementQuestionIds(first, first), []);
  assert.deepEqual(verificationDisagreementQuestionIds(first, second, ["q2"]), ["q2"]);

  const explicitBlank = question({
    questionId: "q1",
    transcript: "",
    extractedAnswer: "",
    score: 0,
    needsReview: true,
    rationale: "پاسخی در تصویر دیده نشد.",
    flags: ["missing_answer"],
  });
  assert.deepEqual(
    verificationDisagreementQuestionIds(auditResult([question({ questionId: "q1" })]), auditResult([explicitBlank]), ["q1"]),
    ["q1"],
    "a blank/illegible second opinion must not disappear just because the merger preserves a first-pass transcript",
  );
});
