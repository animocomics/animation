import assert from "node:assert/strict";
import test from "node:test";
import { buildQuestionsFromAnswerKeyDraft } from "../lib/answer-key-draft";
import type { AnswerKeyDraft } from "../lib/types";

function draft(answers: AnswerKeyDraft["answers"]): AnswerKeyDraft {
  return {
    answers,
    warnings: [],
    sourceNames: ["key.pdf"],
    importedAt: "2026-11-05T00:00:00.000Z",
  };
}

function entry(overrides: Partial<AnswerKeyDraft["answers"][number]> = {}): AnswerKeyDraft["answers"][number] {
  return {
    questionNumber: 1,
    answer: "پاسخ مرجع",
    selectedOptions: [],
    maxScore: 2,
    rubric: [],
    complete: true,
    issues: [],
    ...overrides,
  };
}

test("numbered answer-key rows become reviewable questions without fabricating question text", () => {
  const built = buildQuestionsFromAnswerKeyDraft(draft([
    entry({ questionNumber: 4, answer: "ب", maxScore: 1.5 }),
  ]));
  assert.equal(built.questions.length, 1);
  assert.equal(built.questions[0].number, 4);
  assert.equal(built.questions[0].type, "multiple_choice");
  assert.equal(built.questions[0].maxScore, 1.5);
  assert.equal(built.questions[0].promptUnavailable, true);
  assert.equal(built.questions[0].prompt, "صورت سؤال در فایل‌های ارسالی موجود نیست.");
  assert.equal(built.questions[0].answer, "گزینهٔ ب");
  assert.deepEqual(built.questions[0].options, ["گزینهٔ الف", "گزینهٔ ب", "گزینهٔ ج", "گزینهٔ د"]);
  assert.equal(built.questions[0].answerKeyNeedsReview, true, "without a question map, the single/multiple-choice type and true option count still need teacher confirmation");
  assert.match(built.questions[0].answerKeyReviewNote ?? "", /تک‌پاسخی\/چندپاسخی/);
});

test("complete explicit criteria are preserved and linked; absent totals are never derived from their sum", () => {
  const rubric = [
    { label: "روش", description: "رابطهٔ خوانده‌شده", points: 0.5 },
    { label: "نتیجه", description: "پاسخ نهایی", points: 1.25 },
  ];
  const explicit = buildQuestionsFromAnswerKeyDraft(draft([
    entry({ questionNumber: 7, answer: "پاسخ تشریحی", maxScore: 1.75, rubric }),
  ]));
  assert.equal(explicit.questions[0].maxScore, 1.75);
  assert.deepEqual(explicit.questions[0].rubric.map(({ label, description, points }) => ({ label, description, points })), rubric);
  assert.equal(explicit.questions[0].answerKeyNeedsReview, false);

  const missingTotal = buildQuestionsFromAnswerKeyDraft(draft([
    entry({ questionNumber: 8, answer: "پاسخ تشریحی", maxScore: null, rubric }),
  ]));
  assert.equal(missingTotal.questions[0].maxScore, 0, "the sum of criteria is not silently promoted to the question total");
  assert.equal(missingTotal.questions[0].answerKeyNeedsReview, true);
  assert.match(missingTotal.questions[0].answerKeyReviewNote ?? "", /نمرهٔ کل/);
  assert.ok(missingTotal.warnings.some((warning) => warning.includes("حدس زده نشد")));
});

test("an open response with no printed rubric remains review-only instead of receiving an invented score", () => {
  const built = buildQuestionsFromAnswerKeyDraft(draft([
    entry({ questionNumber: 2, answer: "پاسخ کوتاه", maxScore: 3, rubric: [] }),
  ]));
  assert.equal(built.questions[0].maxScore, 3, "the explicit total is retained");
  assert.equal(built.questions[0].answerKeyNeedsReview, true);
  assert.equal(built.questions[0].answerKeyRequiresRubric, true, "the no-auto-score rule remains even if a question prompt is later supplied");
  assert.match(built.questions[0].answerKeyReviewNote ?? "", /معیار نمره‌دهی صریح/);
  assert.ok(built.warnings.some((warning) => warning.includes("نمرهٔ خودکار حدس زده نمی‌شود")));
});

test("incomplete, ambiguous and duplicate rows never get attached by number", () => {
  const built = buildQuestionsFromAnswerKeyDraft(draft([
    entry({ questionNumber: 1, answer: "پاسخ اول" }),
    entry({ questionNumber: 2, answer: "پاسخ مبهم", complete: false, issues: ["عدد کنار معیار ناخواناست."] }),
    entry({ questionNumber: 3, answer: "پاسخ تکراری الف" }),
    entry({ questionNumber: 3, answer: "پاسخ تکراری ب" }),
    entry({ questionNumber: 0, answer: "شماره نامعتبر" }),
  ]));
  assert.deepEqual(built.questions.map((question) => question.number), [1, 2]);
  assert.equal(built.questions[1].answerKeyNeedsReview, true);
  assert.match(built.questions[1].answerKeyReviewNote ?? "", /عدد کنار معیار ناخواناست/);
  assert.ok(built.warnings.some((warning) => warning.includes("شمارهٔ 3") && warning.includes("بیش از یک ردیف")));
  assert.ok(built.warnings.some((warning) => warning.includes("شمارهٔ معتبر")));
});

test("a missing number between key rows is reported instead of silently treated as a complete set", () => {
  const built = buildQuestionsFromAnswerKeyDraft(draft([
    entry({ questionNumber: 1 }),
    entry({ questionNumber: 3 }),
  ]));
  assert.deepEqual(built.questions.map((question) => question.number), [1, 3]);
  assert.ok(built.warnings.some((warning) => warning.includes("شماره‌های 2") && warning.includes("با اصل کلید بررسی کنید")));
});

test("multiple marked key options are represented as a multi-response key without inventing option text", () => {
  const built = buildQuestionsFromAnswerKeyDraft(draft([
    entry({ questionNumber: 5, answer: "", selectedOptions: [1, 4], maxScore: 2 }),
  ]));
  assert.equal(built.questions[0].type, "multiple_response");
  assert.equal(built.questions[0].answer, "گزینهٔ الف، گزینهٔ د");
  assert.equal(built.questions[0].answerKeyNeedsReview, true, "the teacher confirms multi-response type and option count when the question page is absent");
});
