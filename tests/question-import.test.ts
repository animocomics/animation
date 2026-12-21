import assert from "node:assert/strict";
import test from "node:test";
import { MAX_FILE_SIZE_BYTES, MAX_FILE_BASE64_LENGTH } from "../lib/file-constraints";
import { saveUserFile } from "../lib/server/file-storage";
import { rubricScore } from "../lib/utils";
import {
  buildQuestionImportPrompt,
  buildQuestionImportRepairPrompt,
  compactQuestionImportWarnings,
  importNotesOf,
  inferQuestionRecoveryPages,
  QUESTION_IMPORT_SYSTEM_INSTRUCTIONS,
  normalizeImportedQuestions,
  QuestionImportValidationError,
  questionImportJsonSchema,
  questionImportResultSchema,
  salvageQuestionImport,
} from "../lib/server/question-import-schema";

function completeImport() {
  return questionImportResultSchema.parse({
    questions: [{
      number: 1,
      type: "short_answer",
      prompt: "تعریف سلول را بنویسید.",
      maxScore: 2,
      answer: "سلول واحد ساختاری و عملکردی جانداران است.",
      options: [],
      acceptedAnswers: [],
      rubric: [],
      complete: true,
      issues: [],
    }],
    warnings: [],
  });
}

test("question import keeps a readable draft and leaves an absent detailed rubric empty", () => {
  const draft = normalizeImportedQuestions(completeImport());
  assert.equal(draft.questions.length, 1);
  assert.equal(draft.questions[0].number, 1);
  assert.deepEqual(draft.sourceQuestionNumbers, [1], "the printed question number stays available for review and separate-key workflows");
  assert.equal(draft.questions[0].maxScore, 2);
  assert.deepEqual(draft.questions[0].rubric, [], "no rubric criteria are synthesized when the sheet has none");
  assert.ok(!draft.warnings.some((warning) => warning.includes("بارم تفصیلی")));
  assert.ok(draft.questions[0].id.startsWith("question_"));
});

test("a readable question with no printed score is kept with score zero and a teacher-facing warning", () => {
  const imported = questionImportResultSchema.parse({
    questions: [{
      number: 1, type: "short_answer", prompt: "تعریف سلول را بنویسید.", maxScore: 0,
      answer: "سلول واحد ساختاری و عملکردی جانداران است.", options: [], acceptedAnswers: [], rubric: [],
      complete: false, issues: ["نمرهٔ سؤال در برگه مشخص نیست؛ معلم باید آن را تعیین کند."],
    }],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(imported);
  assert.equal(draft.questions.length, 1, "an unknown score must not discard a readable question");
  assert.equal(draft.questions[0].maxScore, 0, "zero is the unknown sentinel, not an inferred score");
  assert.deepEqual(draft.questions[0].rubric, []);
  assert.deepEqual(draft.dropped, []);
  assert.ok(draft.warnings.some((warning) => /نمرهٔ صریح سؤال‌های 1/.test(warning) && /ویرایشگر وارد کنید/.test(warning)));
});

test("a missing or blank score is normalized to the unknown zero sentinel", () => {
  for (const scoreValue of [undefined, null, ""]) {
    const question: Record<string, unknown> = {
      number: 1, type: "short_answer", prompt: "سؤال خوانا", answer: "پاسخ خوانا",
      options: [], acceptedAnswers: [], rubric: [], complete: false, issues: [],
    };
    if (scoreValue !== undefined) question.maxScore = scoreValue;
    const imported = questionImportResultSchema.parse({ questions: [question], warnings: [] });
    assert.equal(imported.questions[0].maxScore, 0, "absence is retained instead of failing schema validation");
    const draft = normalizeImportedQuestions(imported);
    assert.equal(draft.questions.length, 1);
    assert.equal(draft.questions[0].maxScore, 0);
  }
});

test("an existing detailed rubric is preserved but never used to guess a missing question score", () => {
  const imported = questionImportResultSchema.parse({
    questions: [{
      number: 1, type: "short_answer", prompt: "سؤال خوانا", maxScore: 0, answer: "پاسخ خوانا",
      options: [], acceptedAnswers: [], rubric: [{ label: "روش حل", description: "گام دیده‌شده روی برگه", points: 2 }],
      complete: false, issues: [],
    }],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(imported);
  assert.equal(draft.questions.length, 1);
  assert.equal(draft.questions[0].maxScore, 0);
  assert.equal(draft.questions[0].rubric[0].points, 2);
  assert.ok(draft.warnings.some((warning) => /نمرهٔ نامشخص/.test(warning)));
});

test("one combined-document result carries question text, printed answer, explicit score and rubric together", () => {
  const result = completeImport();
  assert.equal(result.questions[0].prompt, "تعریف سلول را بنویسید.");
  assert.equal(result.questions[0].answer, "سلول واحد ساختاری و عملکردی جانداران است.");
  assert.equal(result.questions[0].maxScore, 2);
  const required = questionImportJsonSchema.properties.questions.items.required;
  assert.ok(required.includes("answer"));
  assert.ok(required.includes("maxScore"));
  assert.ok(required.includes("rubric"));
  assert.match(QUESTION_IMPORT_SYSTEM_INSTRUCTIONS, /نمرهٔ صریح/);
  assert.match(QUESTION_IMPORT_SYSTEM_INSTRUCTIONS, /اگر نمره روی برگه غایب یا ناخواناست، maxScore را 0 بگذار/);
  assert.match(QUESTION_IMPORT_SYSTEM_INSTRUCTIONS, /سؤال خوانا را به‌خاطر نمرهٔ نامشخص حذف نکن/);
  assert.match(QUESTION_IMPORT_SYSTEM_INSTRUCTIONS, /بارم تفصیلی/);
});

test("question and answer page locators are retained for recovery, while LaTeX is converted before the draft reaches the UI", () => {
  const imported = questionImportResultSchema.parse({
    questions: [{
      number: "1", sourcePage: "۲", answerPage: "۳", type: "math", prompt: "$\\frac{M_e}{M_g} = R^2$",
      maxScore: 1, answer: "\\(x_1^2 = \\sqrt{4}\\)", options: [], acceptedAnswers: [],
      rubric: [{ label: "\\mathrm{روش}", description: "ثبت $x^2$", points: 1 }], complete: true, issues: [],
    }],
    warnings: [],
  });
  assert.equal(imported.questions[0].sourcePage, 2);
  assert.equal(imported.questions[0].answerPage, 3);
  assert.equal(imported.questions[0].prompt, "Mₑ/M₍g₎ = R²");
  assert.equal(imported.questions[0].answer, "x₁² = √(4)");
  assert.equal(imported.questions[0].rubric[0].label, "روش");
  assert.ok(questionImportJsonSchema.properties.questions.items.required.includes("sourcePage"));
  assert.ok(questionImportJsonSchema.properties.questions.items.required.includes("answerPage"));
});

test("recovery page inference follows observed answer-key pages and falls back to all pages when none are known", () => {
  const questions = [
    { number: 1, sourcePage: 1, answerPage: 4 },
    { number: 2, sourcePage: 2, answerPage: 4 },
    { number: 3, sourcePage: 3, answerPage: null },
  ];
  assert.deepEqual(inferQuestionRecoveryPages(questions, [3], [1, 2, 3, 4, 5]), [3, 4]);
  assert.deepEqual(inferQuestionRecoveryPages(questions.map(({ number, sourcePage }) => ({ number, sourcePage })), [2], [1, 2, 3]), [1, 2, 3]);
});

test("draft warning compaction groups repeated missing-key notes without hiding distinct rubric conflicts", () => {
  const parsed = questionImportResultSchema.parse({
    questions: [
      { number: 1, type: "short_answer", prompt: "سؤال یک", maxScore: 1, answer: "", options: [], acceptedAnswers: [], rubric: [], complete: false, issues: [] },
      { number: 2, type: "short_answer", prompt: "سؤال دو", maxScore: 0, answer: "", options: [], acceptedAnswers: [], rubric: [], complete: false, issues: ["نمره ناخواناست؛ بارم ریز با کلید تعارض دارد"] },
    ],
    warnings: ["کلید سؤال‌های 1، 2 در برگه خوانده نشد؛ دوباره کلید را وارد کنید.", "همهٔ 5 تصویر به‌ترتیب در 2 درخواست ارسال شدند."],
  });
  const draft = normalizeImportedQuestions(parsed);
  const warnings = compactQuestionImportWarnings(draft.warnings, draft.questions, { expectedQuestionCount: 2, expectsAnswerKey: true });
  assert.equal(warnings.filter((warning) => warning.includes("کلید/پاسخ سؤال‌های")).length, 1);
  assert.match(warnings.find((warning) => warning.includes("کلید/پاسخ")) ?? "", /۱، ۲/);
  assert.match(warnings.join("\n"), /تعارض دارد/);
  assert.doesNotMatch(warnings.join("\n"), /2 درخواست ارسال شدند/);
});

test("a three-criterion rubric totalling 0.75 matches a 0.75 question score", () => {
  const imported = questionImportResultSchema.parse({
    questions: [{
      number: 1, type: "short_answer", prompt: "سؤال اعشاری", maxScore: 0.75, answer: "پاسخ",
      options: [], acceptedAnswers: [], rubric: [
        { label: "معیار یک", description: "", points: 0.25 },
        { label: "معیار دو", description: "", points: 0.25 },
        { label: "معیار سه", description: "", points: 0.25 },
      ], complete: true, issues: [],
    }],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(imported);
  assert.equal(draft.questions.length, 1);
  assert.equal(draft.questions[0].maxScore, 0.75);
  assert.equal(rubricScore(draft.questions[0]), 0.75);
  assert.deepEqual(draft.dropped, [], "cent-precision comparison must not reject an exactly matching rubric");
});

test("printed question numbers stay fixed and a missing source number becomes a blank slot", () => {
  const imported = questionImportResultSchema.parse({
    questions: [
      { number: 1, type: "short_answer", prompt: "سؤال یک", maxScore: 1, answer: "پاسخ یک", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
      { number: 3, type: "short_answer", prompt: "سؤال سه", maxScore: 1, answer: "پاسخ سه", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
    ],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(imported);
  assert.deepEqual(draft.questions.map((question) => question.number), [1, 2, 3]);
  assert.deepEqual(draft.questions.map((question) => question.prompt), ["سؤال یک", "", "سؤال سه"]);
  assert.equal(draft.questions[1].maxScore, 0, "a blank slot must not receive a guessed score");
  assert.deepEqual(draft.sourceQuestionNumbers, [1, 2, 3], "the source map remains aligned with the printed numbers and blank slot");
  assert.ok(draft.warnings.some((warning) => /سؤال‌های 2/.test(warning) && /جای خالی/.test(warning)));
});

test("a marker-only unreadable prompt becomes a blank row at its own printed number", () => {
  const imported = questionImportResultSchema.parse({
    questions: [
      { number: 1, type: "short_answer", prompt: "سؤال یک", maxScore: 1, answer: "پاسخ یک", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
      { number: 2, type: "short_answer", prompt: "[ناخوانا]", maxScore: 0, answer: "", options: [], acceptedAnswers: [], rubric: [], complete: false, issues: ["متن ناخوانا"] },
      { number: 3, type: "short_answer", prompt: "سؤال سه", maxScore: 1, answer: "پاسخ سه", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
    ],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(imported);
  assert.deepEqual(draft.questions.map((question) => [question.number, question.prompt]), [[1, "سؤال یک"], [2, ""], [3, "سؤال سه"]]);
});

test("duplicate or unreadable printed numbers are marked un-linkable instead of guessed", () => {
  const imported = questionImportResultSchema.parse({
    questions: [
      { number: 1, type: "short_answer", prompt: "سؤال یک", maxScore: 1, answer: "پاسخ یک", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
      { number: 1, type: "short_answer", prompt: "سؤال دوم با شمارهٔ تکراری", maxScore: 1, answer: "پاسخ دوم", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
      { number: 0, type: "short_answer", prompt: "شماره ناخوانا", maxScore: 1, answer: "پاسخ", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
    ],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(imported);
  assert.deepEqual(draft.sourceQuestionNumbers, [null, null, null]);
});

test("a question the model flagged incomplete is kept with its note when nothing crucial is missing", () => {
  const draft = completeImport();
  draft.questions[0].complete = false;
  draft.questions[0].answer = "";
  draft.questions[0].issues = ["کلید در تصویر بریده شده است."];
  const result = normalizeImportedQuestions(draft);
  assert.equal(result.questions.length, 1, "the readable question must not be thrown away");
  assert.equal(result.questions[0].answer, "");
  assert.deepEqual(result.dropped, []);
  assert.ok(result.warnings.some((warning) => warning.includes("کلید سؤال‌های 1")), "a missing key is named as a warning");
  assert.deepEqual(importNotesOf(result.questions[0]), ["پاسخ مرجع خوانده نشد و باید دستی نوشته شود", "کلید در تصویر بریده شده است."]);
});

test("an empty or unusable transport batch is surfaced as a warning only when other batches can contribute", () => {
  const empty = { questions: [], warnings: [] };
  assert.equal(salvageQuestionImport(empty).result?.questions.length, 0, "a valid single-call empty result remains empty for the final validator");
  const emptyBatch = salvageQuestionImport(empty, { allowEmptyBatch: true });
  assert.deepEqual(emptyBatch.result?.questions, []);
  assert.ok(emptyBatch.result?.warnings.some((warning) => warning.includes("دسته‌های دیگر")));
  assert.throws(() => normalizeImportedQuestions(emptyBatch.result!), QuestionImportValidationError, "an all-empty document still cannot become a draft");

  const unreadableBatch = salvageQuestionImport({
    questions: [{ number: 1, type: "unknown", prompt: "", maxScore: 0, answer: "", options: [], acceptedAnswers: [], rubric: [], complete: false, issues: [] }],
    warnings: [],
  }, { allowEmptyBatch: true });
  assert.equal(unreadableBatch.result?.questions.length, 1, "an unreadable printed row survives schema salvage");
  const blankDraft = normalizeImportedQuestions(unreadableBatch.result!);
  assert.deepEqual(blankDraft.questions.map((question) => [question.number, question.prompt]), [[1, ""]]);
  assert.equal(blankDraft.dropped.length, 1, "the unreadable content is not mistaken for a usable question");
  assert.equal(salvageQuestionImport({ questions: [{ type: "unknown" }], warnings: [] }).result, null, "rows without any trustworthy number or structure remain strict");
});

test("a readable question survives a conflicting rubric total and keeps its printed slot", () => {
  const mixed = questionImportResultSchema.parse({
    questions: [
      { number: 1, type: "short_answer", prompt: "تعریف سلول", maxScore: 2, answer: "واحد ساختاری", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
      { number: 2, type: "short_answer", prompt: "بارم اشتباه", maxScore: 2, answer: "پاسخ", options: [], acceptedAnswers: [], rubric: [{ label: "گام", description: "شرح", points: 1 }], complete: true, issues: [] },
      { number: 3, type: "multiple_choice", prompt: "گزینهٔ ناخوانا", maxScore: 1, answer: "الف", options: ["الف", "[ناخوانا]"], acceptedAnswers: [], rubric: [], complete: true, issues: [] },
    ],
    warnings: [],
  });
  const result = normalizeImportedQuestions(mixed);
  assert.deepEqual(result.questions.map((question) => question.prompt), ["تعریف سلول", "بارم اشتباه", "گزینهٔ ناخوانا"]);
  assert.deepEqual(result.questions.map((question) => question.number), [1, 2, 3]);
  assert.deepEqual(result.dropped, [], "a readable prompt/key is not blanked just because its score and rubric disagree");
  assert.deepEqual(result.droppedSourceQuestionNumbers, []);
  assert.equal(result.questions[1].rubric[0].points, 1, "the observed rubric is preserved, not silently balanced");
  assert.ok(importNotesOf(result.questions[1]).some((note) => /جمع بارم.*برابر نیست/.test(note)), "the conflict remains visible for teacher review");
  assert.ok(importNotesOf(result.questions[2]).some((note) => note.includes("ناخوانا")), "the unreadable option is named as a note");
});

test("when nothing is usable the original printed row remains as a blank placeholder", () => {
  const nothing = questionImportResultSchema.parse({
    questions: [{ number: 4, type: "unknown", prompt: "متن مبهم", maxScore: 0, answer: "", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(nothing);
  assert.deepEqual(draft.questions.map((question) => [question.number, question.prompt]), [[4, ""]]);
  assert.deepEqual(draft.dropped.map((item) => item.number), [4]);
  assert.ok(draft.warnings.some((warning) => /سؤال‌های 4/.test(warning) && /جای خالی/.test(warning)));
});

test("a blank prompt is accepted only as an import placeholder, never as a finished question", () => {
  const imported = questionImportResultSchema.parse({
    questions: [{ number: 1, type: "short_answer", prompt: "   ", maxScore: 1, answer: "", options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [] }],
    warnings: [],
  });
  const draft = normalizeImportedQuestions(imported);
  assert.deepEqual(draft.questions.map((question) => [question.number, question.prompt, question.maxScore]), [[1, "", 0]]);
});

test("question import prompt carries explicit file roles and the storage limit is 100 MiB", () => {
  const prompt = buildQuestionImportPrompt(JSON.stringify([{ file: 1, role: "فقط سؤال" }, { file: 2, role: "فقط کلید/پاسخ معلم" }]));
  assert.match(prompt, /فقط سؤال/);
  assert.match(prompt, /فقط کلید/);
  assert.match(prompt, /یک سند آزمون/);
  assert.match(prompt, /پاسخ مرجع/);
  assert.match(prompt, /نمرهٔ صریح/);
  assert.match(prompt, /بارم تفصیلی/);
  assert.match(prompt, /حدس|احتمالی/);
  assert.equal(MAX_FILE_SIZE_BYTES, 100 * 1024 * 1024);
  assert.ok(MAX_FILE_BASE64_LENGTH >= Math.ceil(MAX_FILE_SIZE_BYTES * 4 / 3));
});

test("question-import recovery prompt is constrained to missing numbers and keeps the whole-document count", () => {
  const prompt = buildQuestionImportRepairPrompt("[{\"file\":1,\"role\":\"combined\"}]", 20, [7, 3, 7]);
  assert.match(prompt, /فقط سؤال‌هایی/);
  assert.match(prompt, /3، 7/);
  assert.match(prompt, /هیچ شمارهٔ دیگری را تکرار نکن/);
  assert.match(prompt, /expectedQuestionCount باید 20 بماند/);
});

test("server upload validation rejects a file above 100 MiB before storage", async () => {
  const file = new File([new Uint8Array(10)], "oversize.png", { type: "image/png" });
  Object.defineProperty(file, "size", { value: MAX_FILE_SIZE_BYTES + 1 });
  await assert.rejects(saveUserFile("user_smoke", "file_oversize", file), /۱۰۰ مگابایت/);
});

/**
 * "It does not read the handwriting, and it did not read the key in the middle of a
 * multiple-choice question."
 *
 * Two separate causes, both real:
 * 1. The instructions said to take a test key "only from the answer sheet", so a key
 *    written or ticked on the question page told the model to ignore the very evidence
 *    the teacher had photographed.
 * 2. A test item with no key came back with an empty answer and no note, so a question
 *    that had definitely not been read looked finished in the draft.
 */
test("the instructions treat handwriting and on-sheet keys as evidence", async () => {
  const { QUESTION_IMPORT_SYSTEM_INSTRUCTIONS: text } = await import("../lib/server/question-import-schema");
  assert.match(text, /دست‌خط را باید بخوانی/, "handwriting must be an explicit duty");
  assert.match(text, /علامت خورده/, "a ticked option is a key");
  assert.match(text, /کلید تستی مشخص نیست/, "an unknown test key must be declared, not invented");
  assert.doesNotMatch(text, /کلید را فقط از پاسخ‌نامه بردار/, "the old rule told the model to ignore an on-sheet key");
});

test("a test item whose key was not read says so instead of looking finished", () => {
  const draft = questionImportResultSchema.parse({
    questions: [{
      number: 3, type: "multiple_choice", prompt: "کدام گزینه درست است؟", maxScore: 1, answer: "",
      options: ["الف", "ب", "ج", "د"], acceptedAnswers: [], rubric: [], complete: true, issues: [],
    }],
    warnings: [],
  });
  const result = normalizeImportedQuestions(draft);
  assert.equal(result.questions.length, 1, "the wording and options are still worth keeping");
  const notes = importNotesOf(result.questions[0]);
  assert.ok(notes.some((note) => /کلید این سؤال تستی خوانده نشد/.test(note)), "the missing key must be named on the question");
  assert.ok(result.warnings.some((warning) => /کلید سؤال‌های 3/.test(warning)), "and summarised in the warnings");
});

test("a descriptive item with no key is still a real gap in the model's reading", () => {
  const draft = questionImportResultSchema.parse({
    questions: [{
      number: 1, type: "essay", prompt: "توضیح بده.", maxScore: 4, answer: "",
      options: [], acceptedAnswers: [], rubric: [], complete: true, issues: [],
    }],
    warnings: [],
  });
  const result = normalizeImportedQuestions(draft);
  assert.equal(result.questions.length, 1);
  assert.ok(importNotesOf(result.questions[0]).some((note) => /پاسخ مرجع خوانده نشد/.test(note)));
  assert.equal(result.questions[0].prompt, "توضیح بده.", "the readable part must survive");
});

test("the reader is told exactly how to write a fraction, and never to guess one", () => {
  const text = QUESTION_IMPORT_SYSTEM_INSTRUCTIONS;
  assert.match(text, /کسر/);
  assert.match(text, /۳\/۴/, "the canonical form is shown, not described");
  assert.match(text, /خط کسری/, "the stacked layout must be named");
  assert.match(text, /کسر ناخوانا/, "an unreadable fraction must be declared, not invented");
  assert.match(text, /نه ۲۵۴۱/, "the exact failure (digits melting together) is called out");
});
