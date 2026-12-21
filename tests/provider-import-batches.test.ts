import assert from "node:assert/strict";
import test from "node:test";
import { mergeAnswerKeyProviderResponses, mergeFocusedQuestionRecovery, mergeQuestionProviderResponses, planQuestionImportRepairBatches, recoverMissingQuestionImportResponses } from "../lib/server/provider-import-batches";
import type { AnswerKeyImportResult } from "../lib/server/answer-key-import-schema";
import type { QuestionImportResult } from "../lib/server/question-import-schema";

function answerResult(overrides: Partial<AnswerKeyImportResult["answers"][number]> & { questionNumber: number }): AnswerKeyImportResult["answers"][number] {
  return {
    questionNumber: overrides.questionNumber,
    answer: overrides.answer ?? "",
    selectedOptions: overrides.selectedOptions ?? [],
    maxScore: overrides.maxScore ?? null,
    rubric: overrides.rubric ?? [],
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

test("truncated whole-document imports plan bounded repairs for only missing printed question numbers", () => {
  const question = (number: number): QuestionImportResult["questions"][number] => ({
    number,
    type: "short_answer",
    prompt: `سؤال ${number}`,
    maxScore: 1,
    answer: "پاسخ",
    options: [],
    acceptedAnswers: [],
    rubric: [],
    complete: true,
    issues: [],
  });
  const partial: QuestionImportResult = {
    questions: [question(1), question(2)],
    warnings: ["JSON ناقص"],
    expectedQuestionCount: 10,
  };
  assert.deepEqual(planQuestionImportRepairBatches(partial), [[3, 4, 5, 6], [7, 8, 9, 10]]);
  assert.deepEqual(planQuestionImportRepairBatches({ ...partial, expectedQuestionCount: undefined }), []);
  assert.deepEqual(planQuestionImportRepairBatches({ ...partial, questions: [question(0)] }), [], "an unnumbered result is not repaired by guessing its printed number");
  assert.deepEqual(planQuestionImportRepairBatches({ ...partial, questions: Array.from({ length: 10 }, (_, index) => question(index + 1)) }), []);
});

test("truncated imports retry only unresolved question numbers and narrow groups when a response is still short", async () => {
  const question = (number: number): QuestionImportResult["questions"][number] => ({
    number,
    type: "short_answer",
    prompt: `سؤال ${number}`,
    maxScore: 1,
    answer: "پاسخ",
    options: [],
    acceptedAnswers: [],
    rubric: [],
    complete: true,
    issues: [],
  });
  const initial: QuestionImportResult = { questions: [question(1), question(2)], warnings: [], expectedQuestionCount: 6 };
  const calls: number[][] = [];
  const recovered = await recoverMissingQuestionImportResponses(
    { result: initial, usage: { inputTokens: 100, outputTokens: 20 } },
    {
      maxAdditionalCalls: 4,
      call: async (numbers) => {
        calls.push(numbers);
        return {
          result: { questions: numbers.slice(0, 2).map(question), warnings: [] },
          usage: { inputTokens: 50, outputTokens: 10 },
        };
      },
    },
  );
  assert.deepEqual(calls, [[3, 4, 5, 6], [5, 6]]);
  assert.deepEqual(recovered.recoveredQuestionNumbers, [3, 4, 5, 6]);
  assert.deepEqual(recovered.unresolvedQuestionNumbers, []);
  assert.equal(recovered.expectedQuestionCount, 6);
  assert.equal(recovered.responses.length, 3);
  assert.deepEqual(recovered.responses.at(-1)?.result.questions.map((item) => item.number), [5, 6]);
});

test("targeted question recovery can isolate each missing source row into a one-question repair", async () => {
  const question = (number: number): QuestionImportResult["questions"][number] => ({
    number,
    type: "short_answer",
    prompt: `سؤال ${number}`,
    maxScore: 1,
    answer: "پاسخ",
    options: [],
    acceptedAnswers: [],
    rubric: [],
    complete: true,
    issues: [],
  });
  const calls: number[][] = [];
  const recovered = await recoverMissingQuestionImportResponses(
    { result: { questions: [question(1)], warnings: [], expectedQuestionCount: 4 }, usage: { inputTokens: 1, outputTokens: 1 } },
    {
      maxAdditionalCalls: 3,
      maxQuestionsPerCall: 1,
      call: async (numbers) => {
        calls.push(numbers);
        return { result: { questions: numbers.map(question), warnings: [] }, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  );
  assert.deepEqual(calls, [[2], [3], [4]]);
  assert.deepEqual(recovered.recoveredQuestionNumbers, [2, 3, 4]);
  assert.deepEqual(recovered.unresolvedQuestionNumbers, []);
});

test("targeted recovery keeps unfinished targets visible when its call budget is exhausted", async () => {
  const question = (number: number): QuestionImportResult["questions"][number] => ({
    number,
    type: "short_answer",
    prompt: `سؤال ${number}`,
    maxScore: 1,
    answer: "پاسخ",
    options: [],
    acceptedAnswers: [],
    rubric: [],
    complete: true,
    issues: [],
  });
  const recovered = await recoverMissingQuestionImportResponses(
    { result: { questions: [question(1)], warnings: [], expectedQuestionCount: 5 }, usage: { inputTokens: 1, outputTokens: 1 } },
    {
      maxAdditionalCalls: 1,
      call: async (numbers) => ({
        result: { questions: [question(numbers[0])], warnings: [] },
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    },
  );
  assert.equal(recovered.attemptedCalls, 1);
  assert.deepEqual(recovered.recoveredQuestionNumbers, [2]);
  assert.deepEqual(recovered.unresolvedQuestionNumbers, [3, 4, 5]);
});

test("focused answer-key recovery requests only explicit targets, even when those question rows were present", async () => {
  const question = (number: number, answer = ""): QuestionImportResult["questions"][number] => ({
    number, type: "short_answer", prompt: `سؤال ${number}`, maxScore: 1, answer,
    options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [],
  });
  const seed: QuestionImportResult = { questions: [], warnings: [], expectedQuestionCount: 5 };
  assert.deepEqual(planQuestionImportRepairBatches(seed, 2, [2, 4]), [[2, 4]]);
  const calls: number[][] = [];
  const recovered = await recoverMissingQuestionImportResponses(
    { result: seed, usage: { inputTokens: 0, outputTokens: 0 } },
    {
      maxAdditionalCalls: 1,
      questionNumbers: [2, 4],
      call: async (numbers) => {
        calls.push(numbers);
        return { result: { questions: numbers.map((number) => question(number, `کلید ${number}`)), warnings: [] }, usage: { inputTokens: 10, outputTokens: 5 } };
      },
    },
  );
  assert.deepEqual(calls, [[2, 4]]);
  assert.deepEqual(recovered.missingQuestionNumbers, [2, 4]);
  assert.deepEqual(recovered.recoveredQuestionNumbers, [2, 4]);
  assert.deepEqual(recovered.unresolvedQuestionNumbers, []);
});

test("focused recovery fills missing fields but never overwrites conflicting observed answers or scores", () => {
  const question = (number: number, overrides: Partial<QuestionImportResult["questions"][number]> = {}): QuestionImportResult["questions"][number] => ({
    number, type: "short_answer", prompt: `سؤال ${number}`, maxScore: number === 1 ? 0 : 1, answer: number === 1 ? "" : "پاسخ اولیه",
    options: [], acceptedAnswers: [], rubric: [], complete: false, issues: [], ...overrides,
  });
  const original: QuestionImportResult = {
    questions: [question(1), question(2, { complete: true })], warnings: [], expectedQuestionCount: 2,
  };
  const merged = mergeFocusedQuestionRecovery(original, [{
    questions: [
      question(1, { answer: "کلید روشن", maxScore: 1, complete: true }),
      question(2, { answer: "کلید متفاوت", maxScore: 2, complete: true }),
    ],
    warnings: [],
  }], [1, 2]);
  assert.deepEqual(merged.improvedQuestionNumbers, [1]);
  assert.equal(merged.result.questions[0].answer, "کلید روشن");
  assert.equal(merged.result.questions[0].maxScore, 1);
  assert.equal(merged.result.questions[0].complete, true);
  assert.equal(merged.result.questions[1].answer, "پاسخ اولیه");
  assert.equal(merged.result.questions[1].maxScore, 1);
  assert.match(merged.warnings.join(" "), /دو خوانش پاسخ مرجع متفاوت/);
  assert.match(merged.warnings.join(" "), /دو خوانش نمرهٔ کل/);
});

test("targeted recovery retains the authoritative count without claiming repeated full-document reads were transport batches", () => {
  const first: QuestionImportResult = {
    questions: [{ number: 1, type: "short_answer", prompt: "سؤال اول", maxScore: 1, answer: "الف", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
    expectedQuestionCount: 2,
  };
  const recovered: QuestionImportResult = {
    questions: [{ number: 2, type: "short_answer", prompt: "سؤال دوم", maxScore: 1, answer: "ب", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
  };
  const merged = mergeQuestionProviderResponses([
    { result: first, usage: { inputTokens: 100, outputTokens: 10 } },
    { result: recovered, usage: { inputTokens: 100, outputTokens: 10 } },
  ], 5, { addTransportBatchWarning: false, expectedQuestionCount: 2 });
  assert.deepEqual(merged.result.questions.map((question) => question.number), [1, 2]);
  assert.equal(merged.result.expectedQuestionCount, 2);
  assert.ok(!merged.result.warnings.some((warning) => warning.includes("2 درخواست")), "recovery calls are not transport batches");
  assert.deepEqual(merged.usage, { inputTokens: 200, outputTokens: 20 });
});

test("answer-key batches prefer a complete observation and refuse conflicting keys", () => {
  const first: AnswerKeyImportResult = {
    answers: [
      answerResult({ questionNumber: 1, complete: false, issues: ["در این دسته دیده نشد"] }),
      answerResult({ questionNumber: 2, answer: "الف", selectedOptions: [1], complete: true }),
      answerResult({ questionNumber: 3, answer: "ج", maxScore: 2, complete: true }),
      answerResult({ questionNumber: 4, answer: "د", maxScore: 2, rubric: [{ label: "گام اول", description: "فرمول", points: 1 }, { label: "گام دوم", description: "حل", points: 1 }], complete: true }),
    ],
    warnings: ["هشدار"],
  };
  const second: AnswerKeyImportResult = {
    answers: [
      answerResult({ questionNumber: 1, answer: "پاسخ دوم", complete: true }),
      answerResult({ questionNumber: 2, answer: "ب", selectedOptions: [2], complete: true }),
      answerResult({ questionNumber: 3, answer: "ج", maxScore: 3, complete: true }),
      answerResult({ questionNumber: 4, answer: "د", maxScore: 2, rubric: [{ label: "پاسخ نهایی", description: "نتیجه", points: 2 }], complete: true }),
    ],
    warnings: ["هشدار"],
  };
  const merged = mergeAnswerKeyProviderResponses([
    { result: first, usage: { inputTokens: 50, outputTokens: 5 } },
    { result: second, usage: { inputTokens: 60, outputTokens: 6 } },
  ], 8);
  assert.equal(merged.result.answers.length, 4);
  assert.deepEqual(merged.result.answers[0], answerResult({ questionNumber: 1, answer: "پاسخ دوم", complete: true }));
  assert.equal(merged.result.answers[1].complete, false, "two complete but different marks must not be silently resolved");
  assert.match(merged.result.answers[1].issues.join(" "), /پاسخ یا بارم متفاوت/);
  assert.equal(merged.result.answers[2].complete, false, "different explicitly printed scores are also a conflict");
  assert.equal(merged.result.answers[2].maxScore, null);
  assert.equal(merged.result.answers[3].complete, false, "different visible rubric breakdowns are a conflict even when the total matches");
  assert.match(merged.result.answers[3].issues.join(" "), /پاسخ یا بارم متفاوت/);
  assert.equal(merged.result.warnings.filter((warning) => warning === "هشدار").length, 1);
  assert.ok(merged.result.warnings.some((warning) => warning.includes("8 تصویر") && warning.includes("2 درخواست")));
  assert.deepEqual(merged.usage, { inputTokens: 110, outputTokens: 11 });
});
