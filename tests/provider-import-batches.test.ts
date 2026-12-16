import assert from "node:assert/strict";
import test from "node:test";
import { mergeAnswerKeyProviderResponses, mergeQuestionProviderResponses, selectAnswerKeySources } from "../lib/server/provider-import-batches";
import type { AnswerKeyImportResult } from "../lib/server/answer-key-import-schema";
import type { QuestionImportResult } from "../lib/server/question-import-schema";

test("the dedicated key pass includes answer-only and combined sources, never question-only sources", () => {
  const files = [
    { name: "questions.pdf — page 1.jpg", data: "q1" },
    { name: "combined.pdf — page 1.jpg", data: "c1" },
    { name: "answers.pdf — page 1.jpg", data: "a1" },
    { name: "questions.pdf — page 2.jpg", data: "q2" },
  ];
  const manifest = files.map((file, index) => ({
    file: index + 1,
    sourceFile: index === 0 || index === 3 ? 1 : index === 1 ? 2 : 3,
    name: file.name,
    role: "teacher selected",
  }));
  const selected = selectAnswerKeySources(files, manifest, ["questions", "combined", "answers"]);
  assert.deepEqual(selected.files.map((file) => file.data), ["c1", "a1"]);
  assert.deepEqual(selected.manifest.map((entry) => [entry.file, entry.sourceFile]), [[1, 2], [2, 3]]);
  assert.throws(() => selectAnswerKeySources(files, manifest.slice(0, 1), ["questions"]), /count did not match/);
});

function answerResult(overrides: Partial<AnswerKeyImportResult["answers"][number]> & { questionNumber: number }): AnswerKeyImportResult["answers"][number] {
  return {
    questionNumber: overrides.questionNumber,
    answer: overrides.answer ?? "",
    selectedOptions: overrides.selectedOptions ?? [],
    complete: overrides.complete ?? false,
    issues: overrides.issues ?? [],
  };
}

test("question batches merge all questions, add a coverage warning, and do not sum partial counts", () => {
  const first: QuestionImportResult = {
    questions: [{ number: 1, type: "short_answer", prompt: "سؤال اول", maxScore: 1, answer: "الف", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: ["هشدار مشترک"],
    expectedQuestionCount: 4,
  };
  const second: QuestionImportResult = {
    questions: [{ number: 2, type: "short_answer", prompt: "سؤال دوم", maxScore: 1, answer: "ب", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: ["هشدار مشترک", "هشدار دوم"],
    expectedQuestionCount: 3,
  };
  const merged = mergeQuestionProviderResponses([
    { result: first, usage: { inputTokens: 100, outputTokens: 10 } },
    { result: second, usage: { inputTokens: 200, outputTokens: 20 } },
  ], 11);
  assert.deepEqual(merged.result.questions.map((question) => question.number), [1, 2]);
  assert.equal(merged.result.expectedQuestionCount, undefined, "partial batch counts must not be added or misreported as whole-document counts");
  assert.equal(merged.result.warnings.filter((warning) => warning === "هشدار مشترک").length, 1);
  assert.ok(merged.result.warnings.some((warning) => warning.includes("11 تصویر") && warning.includes("2 درخواست")));
  assert.deepEqual(merged.usage, { inputTokens: 300, outputTokens: 30 });
});

test("an empty transport batch does not erase questions returned by the other batches", () => {
  const complete: QuestionImportResult = {
    questions: [{ number: 1, type: "short_answer", prompt: "صورت سؤال خوانده‌شده", maxScore: 1, answer: "کلید خوانده‌شده", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
  };
  const empty: QuestionImportResult = {
    questions: [],
    warnings: ["این دسته سؤال کامل و قابل استفاده‌ای برنگرداند؛ چیزی از آن حدس زده نشد و دسته‌های دیگر جداگانه ادغام می‌شوند."],
  };
  const merged = mergeQuestionProviderResponses([
    { result: complete, usage: { inputTokens: 100, outputTokens: 10 } },
    { result: empty, usage: { inputTokens: 80, outputTokens: 3 } },
  ], 6);
  assert.deepEqual(merged.result.questions.map((question) => question.prompt), ["صورت سؤال خوانده‌شده"]);
  assert.ok(merged.result.warnings.some((warning) => warning.includes("این دسته سؤال کامل")));
});

test("a single question-import response retains the model's whole-document count", () => {
  const result: QuestionImportResult = { questions: [], warnings: [], expectedQuestionCount: 7 };
  const merged = mergeQuestionProviderResponses([{ result, usage: { inputTokens: 10, outputTokens: 2 } }], 0);
  assert.equal(merged.result.expectedQuestionCount, 7);
});

test("answer-key batches prefer a complete observation and refuse conflicting keys", () => {
  const first: AnswerKeyImportResult = {
    answers: [
      answerResult({ questionNumber: 1, complete: false, issues: ["در این دسته دیده نشد"] }),
      answerResult({ questionNumber: 2, answer: "الف", selectedOptions: [1], complete: true }),
    ],
    warnings: ["هشدار"],
  };
  const second: AnswerKeyImportResult = {
    answers: [
      answerResult({ questionNumber: 1, answer: "پاسخ دوم", complete: true }),
      answerResult({ questionNumber: 2, answer: "ب", selectedOptions: [2], complete: true }),
    ],
    warnings: ["هشدار"],
  };
  const merged = mergeAnswerKeyProviderResponses([
    { result: first, usage: { inputTokens: 50, outputTokens: 5 } },
    { result: second, usage: { inputTokens: 60, outputTokens: 6 } },
  ], 8);
  assert.equal(merged.result.answers.length, 2);
  assert.deepEqual(merged.result.answers[0], answerResult({ questionNumber: 1, answer: "پاسخ دوم", complete: true }));
  assert.equal(merged.result.answers[1].complete, false, "two complete but different marks must not be silently resolved");
  assert.match(merged.result.answers[1].issues.join(" "), /پاسخ‌های متفاوت/);
  assert.equal(merged.result.warnings.filter((warning) => warning === "هشدار").length, 1);
  assert.ok(merged.result.warnings.some((warning) => warning.includes("8 تصویر") && warning.includes("2 درخواست")));
  assert.deepEqual(merged.usage, { inputTokens: 110, outputTokens: 11 });
});
