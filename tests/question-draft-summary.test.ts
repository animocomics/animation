import assert from "node:assert/strict";
import test from "node:test";
import { summarizeQuestionDraftLimitations } from "../lib/question-draft-summary";
import type { Question } from "../lib/types";

function question(number: number, patch: Partial<Question> = {}): Question {
  return {
    id: `question_${number}`,
    number,
    type: "short_answer",
    prompt: "صورت سؤال",
    maxScore: 2,
    answer: "پاسخ مرجع",
    options: [],
    acceptedAnswers: [],
    partialCredit: false,
    errorCarriedForward: false,
    rubric: [],
    ...patch,
  };
}

test("a combined draft summary keeps every simultaneous grading-critical limitation visible", () => {
  const summary = summarizeQuestionDraftLimitations([
    question(1, { prompt: "", promptUnavailable: true, maxScore: 0, answer: "", answerKeyNeedsReview: true }),
    question(2, { promptUnavailable: true, answerKeyRequiresRubric: true, answerKeyNeedsReview: true }),
    question(3, {
      rubric: [{ id: "r3", label: "گام یک", description: "", points: 1 }],
      maxScore: 2,
    }),
  ], [
    "شمارهٔ ۴ در کلید بیش از یک ردیف دارد؛ این ردیف‌ها وصل نشدند.",
    "بازخوانی تکمیلی ریزبارم کامل نشد؛ خوانش اولیه حفظ شد.",
  ]).join("\n");

  assert.match(summary, /صورت سؤال/);
  assert.match(summary, /بازسازی نشده/);
  assert.match(summary, /کلید\/پاسخ مرجع/);
  assert.match(summary, /نمرهٔ کل/);
  assert.match(summary, /نمرهٔ مثبت/);
  assert.match(summary, /معیار صریح ندارد/);
  assert.match(summary, /نمرهٔ خودکار حدس زده نمی‌شود/);
  assert.match(summary, /جمع معیارهای بارم/);
  assert.match(summary, /پرچم بازبینی دارد/);
  assert.match(summary, /شماره‌های تکراری/);
  assert.match(summary, /بازخوانی یا بازیابی تکمیلی کامل نشد/);
  assert.match(summary, /متن کامل همهٔ نکته‌ها/);
});

test("an ordinary absent detailed rubric is not mislabeled as a grading limitation", () => {
  const summary = summarizeQuestionDraftLimitations([question(1)]).join("\n");
  assert.doesNotMatch(summary, /معیار صریح ندارد/);
  assert.doesNotMatch(summary, /حدس زده نمی‌شود/);
});
