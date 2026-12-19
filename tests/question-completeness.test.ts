import test from "node:test";
import assert from "node:assert/strict";
import { normalizeImportedQuestions, questionImportResultSchema } from "../lib/server/question-import-schema";

/**
 * Question rows are numbered from the printed sheet. A missing or unreadable question
 * becomes a blank draft slot; later readable questions retain their original numbers.
 */

function question(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    number: 1,
    type: "short_answer",
    prompt: "۲+۲ چند است؟",
    maxScore: 1,
    answer: "۴",
    options: [],
    acceptedAnswers: [],
    rubric: [],
    complete: true,
    issues: [],
    ...overrides,
  };
}

function normalize(questions: unknown[]) {
  return normalizeImportedQuestions(questionImportResultSchema.parse({ questions, warnings: [] }));
}

test("two questions numbered the same stay two questions", () => {
  const draft = normalize([
    question({ number: 1, prompt: "سؤال اول", answer: "الف" }),
    question({ number: 1, prompt: "سؤال دوم", answer: "ب" }),
  ]);
  assert.equal(draft.questions.length, 2, "the second question must not be dropped");
  assert.deepEqual(draft.questions.map((item) => item.prompt), ["سؤال اول", "سؤال دوم"]);
  assert.equal(draft.dropped.length, 0);
  assert.match([...draft.warnings, ...draft.questions.map((item) => item.prompt)].join(" "), /تکراری|دوم/);
});

test("a question numbered 0 is kept and numbered by position", () => {
  const draft = normalize([question({ number: 0, prompt: "بدون شماره", answer: "ج" })]);
  assert.equal(draft.questions.length, 1);
  assert.equal(draft.questions[0].number, 1);
  assert.equal(draft.questions[0].answer, "ج");
});

test("the order on the sheet is preserved, not the order of the numbering", () => {
  const draft = normalize([
    question({ number: 2, prompt: "دوم", answer: "۲" }),
    question({ number: 1, prompt: "اول", answer: "۱" }),
  ]);
  assert.deepEqual(draft.questions.map((item) => item.prompt), ["اول", "دوم"]);
});

test("a question whose last line is marked unreadable is kept, with a note", () => {
  // This is the common real case: the model transcribes everything and writes
  // "ناخوانا" for one smudged word. Deleting the question loses a perfectly good key.
  const draft = normalize([
    question({ number: 1, prompt: "خوانا", answer: "۴" }),
    question({ number: 2, prompt: "سؤال دوم (ناخوانا)", answer: "تهران" }),
  ]);
  assert.equal(draft.questions.length, 2, "an honest note must not delete a question");
  assert.equal(draft.dropped.length, 0);
});

test("a readable question without an explicit score is kept for the teacher to score", () => {
  const draft = normalize([question({ number: 2, prompt: "سؤال خوانا", answer: "پاسخ خوانا", maxScore: 0, rubric: [] })]);
  assert.equal(draft.questions.length, 1, "unknown score is not a reason to discard the question");
  assert.equal(draft.questions[0].maxScore, 0, "the importer must not assume a score");
  assert.deepEqual(draft.questions[0].rubric, [], "an absent detailed rubric remains absent");
  assert.equal(draft.dropped.length, 0);
  assert.ok(draft.warnings.some((warning) => /نمرهٔ صریح سؤال‌های 2/.test(warning) && /ویرایشگر وارد کنید/.test(warning)));
});

test("a question with no wording keeps its printed row blank instead of being removed", () => {
  const draft = normalize([question({ number: 1, prompt: "خوانا" }), question({ number: 2, prompt: "" })]);
  assert.deepEqual(draft.questions.map((item) => item.number), [1, 2]);
  assert.deepEqual(draft.questions.map((item) => item.prompt), ["خوانا", ""]);
  assert.ok(draft.warnings.some((warning) => /جای خالی/.test(warning) && /2/.test(warning)));
});

test("a draft that is shorter than the page says so, with the real numbers", () => {
  const draft = normalizeImportedQuestions(questionImportResultSchema.parse({
    questions: [question({ number: 1, prompt: "سؤال اول" })],
    warnings: [],
    expectedQuestionCount: 7,
  }));
  assert.equal(draft.questions.length, 7, "the reported total should be represented by numbered rows");
  assert.deepEqual(draft.questions.map((item) => item.number), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(draft.questions[0].prompt, "سؤال اول");
  assert.ok(draft.questions.slice(1).every((item) => item.prompt === ""), "unread questions remain blank instead of being invented");
  assert.ok(draft.warnings.some((warning) => warning.includes("۷ سؤال") || warning.includes("7 سؤال")), "the count must be named");
  assert.ok(draft.warnings.some((warning) => warning.includes("6 جای خالی")), "the gap must be named");
});

test("a later-numbered page keeps its printed ID when the counted final row is missing", () => {
  const draft = normalizeImportedQuestions(questionImportResultSchema.parse({
    questions: [question({ number: 3, prompt: "سؤال سوم" })],
    warnings: [],
    expectedQuestionCount: 2,
  }));
  assert.deepEqual(draft.questions.map((item) => [item.number, item.prompt]), [[3, "سؤال سوم"], [4, ""]]);
});

test("a complete draft is not nagged", () => {
  const draft = normalizeImportedQuestions(questionImportResultSchema.parse({
    questions: [question({ number: 1, prompt: "الف" }), question({ number: 2, prompt: "ب" })],
    warnings: [],
    expectedQuestionCount: 2,
  }));
  assert.equal(draft.questions.length, 2);
  assert.ok(!draft.warnings.some((warning) => warning.includes("برنگرداند")));
});

test("an absent or nonsense count is ignored rather than treated as zero", () => {
  for (const expectedQuestionCount of [undefined, "", null, "x"]) {
    const draft = normalizeImportedQuestions(questionImportResultSchema.parse({
      questions: [question({ prompt: "الف" })],
      warnings: [],
      expectedQuestionCount,
    }));
    assert.equal(draft.questions.length, 1);
    assert.ok(!draft.warnings.some((warning) => warning.includes("برنگرداند")));
  }
});
