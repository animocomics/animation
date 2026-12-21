import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRubricImportPrompt,
  mergeRubricImportResponses,
  mergeRubricReadIntoAnswerKey,
  mergeRubricReadIntoQuestionImport,
  rubricImportResultSchema,
  salvageRubricImport,
  type RubricImportResult,
} from "../lib/server/rubric-import-schema";
import { normalizeImportedQuestions } from "../lib/server/question-import-schema";
import type { AnswerKeyImportResult } from "../lib/server/answer-key-import-schema";
import type { QuestionImportResult } from "../lib/server/question-import-schema";

const questionImport = (overrides: Partial<QuestionImportResult["questions"][number]> = {}): QuestionImportResult => ({
  questions: [{
    number: 4,
    type: "math",
    prompt: "مسئله را حل کنید.",
    maxScore: 1.5,
    answer: "پاسخ مرجع",
    options: [],
    acceptedAnswers: [],
    rubric: [],
    complete: true,
    issues: [],
    ...overrides,
  }],
  warnings: [],
  expectedQuestionCount: 1,
});

const rubricRead = (overrides: Partial<RubricImportResult["rubrics"][number]> = {}): RubricImportResult => ({
  rubrics: [{
    questionNumber: 4,
    maxScore: 1.5,
    rubric: [
      { label: "روش حل", description: "گام اول", points: 1 },
      { label: "پاسخ نهایی", description: "عدد داخل پرانتز", points: 0.5 },
    ],
    complete: true,
    issues: [],
    ...overrides,
  }],
  warnings: [],
});

test("rubric import normalizes Persian and Arabic printed decimals and fractions", () => {
  const parsed = rubricImportResultSchema.parse({
    rubrics: [{
      questionNumber: "۴",
      maxScore: "۲",
      rubric: [
        { label: "الف", description: "", points: "۰٫۵" },
        { label: "ب", description: "", points: "١/٢" },
        { label: "پ", description: "", points: "۱ ۱/۲" },
      ],
      complete: true,
      issues: [],
    }],
    warnings: null,
  });
  assert.equal(parsed.rubrics[0].questionNumber, 4);
  assert.equal(parsed.rubrics[0].maxScore, 2);
  assert.deepEqual(parsed.rubrics[0].rubric.map((item) => item.points), [0.5, 0.5, 1.5]);
  assert.deepEqual(parsed.warnings, []);
});

test("a malformed score in one audit criterion does not erase the other readable criteria", () => {
  const salvaged = salvageRubricImport({
    rubrics: [{
      questionNumber: "۴",
      maxScore: "۱",
      rubric: [
        { label: "روش", description: "خوانا", points: "۰٫۵" },
        { label: "پاسخ", description: "نمره ناخوانا", points: "نامشخص" },
      ],
      complete: true,
      issues: [],
    }],
    warnings: [],
  });
  assert.equal(salvaged.rubrics.length, 1);
  assert.deepEqual(salvaged.rubrics[0].rubric.map((item) => item.label), ["روش"]);
  assert.equal(salvaged.rubrics[0].complete, false);
  assert.ok(salvaged.rubrics[0].issues.some((issue) => issue.includes("معیارهای خوانای دیگر حفظ شدند")));
  assert.ok(salvaged.warnings.some((warning) => warning.includes("معیار ناقص")));
});

test("focused prompt calls out parenthetical criterion scores without solving the question", () => {
  const prompt = buildRubricImportPrompt(
    '[{"file":1,"name":"صفحه ۱ — بخش ۱ از ۲.jpg"}]',
    [{ number: 4, type: "math", optionCount: 0 }],
    { batchIndex: 0, batchCount: 2 },
  );
  assert.match(prompt, /عددهای داخل پرانتز/);
  assert.match(prompt, /«روش \(۱\) \+ محاسبه \(۰٫۵\)»/);
  assert.match(prompt, /فقط معیارهای دیده‌شده در همین تصویرها/);
  assert.match(prompt, /سؤال یا پاسخ را دوباره حل نکن/);
  assert.match(prompt, /"number":4/);
});

test("rubric crop responses combine complementary criteria and expose score conflicts", () => {
  const merged = mergeRubricImportResponses([
    {
      rubrics: [{
        questionNumber: 4,
        maxScore: 1,
        rubric: [{ label: "روش حل", description: "روش", points: 0.5 }],
        complete: false,
        issues: ["بخش پایینی دیده نشد"],
      }],
      warnings: [],
    },
    {
      rubrics: [{
        questionNumber: 4,
        maxScore: 1.5,
        rubric: [{ label: "پاسخ نهایی", description: "نتیجه", points: 0.5 }],
        complete: false,
        issues: [],
      }],
      warnings: ["برش دوم خوانده شد."],
    },
  ]);
  assert.deepEqual(merged.rubrics[0].rubric.map((item) => item.label), ["روش حل", "پاسخ نهایی"]);
  assert.equal(merged.rubrics[0].complete, false, "partial crops do not claim complete coverage");
  assert.ok(merged.rubrics[0].issues.some((issue) => issue.includes("نمرهٔ کل در برش‌های مختلف")));
  assert.ok(merged.warnings.includes("برش دوم خوانده شد."));
});

test("a complete focused read recovers the missed parenthetical rubric and keeps the answer", () => {
  const initial = questionImport();
  const reconciled = mergeRubricReadIntoQuestionImport(initial, rubricRead());
  assert.equal(reconciled.result.questions[0].answer, "پاسخ مرجع");
  assert.equal(reconciled.result.questions[0].maxScore, 1.5);
  assert.deepEqual(reconciled.result.questions[0].rubric.map((item) => item.points), [1, 0.5]);
  assert.deepEqual(reconciled.improvedQuestionNumbers, [4]);
  const draft = normalizeImportedQuestions(reconciled.result);
  assert.equal(draft.questions.length, 1);
  assert.deepEqual(draft.questions[0].rubric.map((item) => item.points), [1, 0.5]);
});

test("an incomplete mismatched focused rubric cannot blank or reject the original question", () => {
  const initial = questionImport({ maxScore: 2, answer: "کلید اولیه" });
  const incomplete: RubricImportResult = {
    rubrics: [{
      questionNumber: 4,
      maxScore: 2,
      rubric: [{ label: "روش حل", description: "معیار خوانا", points: 1 }],
      complete: false,
      issues: ["نمرهٔ داخل پرانتز نامشخص است"],
    }],
    warnings: [],
  };
  const reconciled = mergeRubricReadIntoQuestionImport(initial, incomplete);
  assert.equal(reconciled.result.questions[0].answer, "کلید اولیه");
  assert.equal(reconciled.result.questions[0].complete, true, "an optional audit cannot downgrade the initial row");
  assert.equal(reconciled.result.questions[0].maxScore, 2);
  assert.deepEqual(reconciled.result.questions[0].rubric, []);
  assert.ok(reconciled.warnings.some((warning) => warning.includes("معیارهای اولیه حذف نشدند")));
  const draft = normalizeImportedQuestions(reconciled.result);
  assert.equal(draft.questions.length, 1);
  assert.equal(draft.questions[0].answer, "کلید اولیه");
  assert.deepEqual(draft.dropped, []);
});

test("an answer-key audit never downgrades completeness or removes the original answer", () => {
  const initial: AnswerKeyImportResult = {
    answers: [{
      questionNumber: 4,
      answer: "پاسخ اولیه",
      selectedOptions: [],
      maxScore: 2,
      rubric: [],
      complete: true,
      issues: [],
    }],
    warnings: [],
  };
  const incomplete: RubricImportResult = {
    rubrics: [{
      questionNumber: 4,
      maxScore: 2,
      rubric: [{ label: "روش حل", description: "معیار ناقص", points: 1 }],
      complete: false,
      issues: ["عنوان معیار دیگر ناخواناست"],
    }],
    warnings: [],
  };
  const reconciled = mergeRubricReadIntoAnswerKey(initial, incomplete);
  assert.equal(reconciled.result.answers[0].answer, "پاسخ اولیه");
  assert.equal(reconciled.result.answers[0].complete, true);
  assert.equal(reconciled.result.answers[0].maxScore, 2);
  assert.deepEqual(reconciled.result.answers[0].rubric, []);
  assert.ok(reconciled.warnings.some((warning) => warning.includes("معیارهای اولیه حذف نشدند")));
});
