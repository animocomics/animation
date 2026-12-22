import assert from "node:assert/strict";
import test from "node:test";
import { applyImportedAnswerKey, answerKeyImportResultSchema, buildAnswerKeyImportPrompt, getAnswerKeyQuestionMap, salvageAnswerKeyImport } from "../lib/server/answer-key-import-schema";
import { QuestionImportValidationError } from "../lib/server/question-import-schema";
import type { Question, QuestionType } from "../lib/types";

function question(number: number, type: QuestionType, options: string[] = []): Question {
  return {
    id: `question_${number}`,
    number,
    type,
    prompt: `صورت سؤال ${number}`,
    maxScore: 2,
    answer: "پاسخ قبلی که نباید به مدل داده شود",
    options,
    acceptedAnswers: ["پاسخ جایگزین موجود"],
    partialCredit: type === "multiple_response",
    errorCarriedForward: false,
    rubric: [{ id: `rubric_${number}`, label: "پاسخ صحیح", description: "بارم موجود", points: 2 }],
  };
}

function questions() {
  return [
    question(1, "multiple_choice", ["الف", "ب", "ج", "د"]),
    question(2, "multiple_response", ["یک", "دو", "سه", "چهار"]),
    question(3, "short_answer"),
  ];
}

function readableKey() {
  return answerKeyImportResultSchema.parse({
    answers: [
      { questionNumber: 1, answer: "", selectedOptions: [3], complete: true, issues: [] },
      { questionNumber: 2, answer: "", selectedOptions: [1, 4], complete: true, issues: [] },
      { questionNumber: 3, answer: "پاسخ رونویسی‌شدهٔ معلم", selectedOptions: [], complete: true, issues: [] },
    ],
    warnings: [],
  });
}

test("separate filled-bubble key updates only answers and preserves every existing question field", () => {
  const existing = questions();
  const before = structuredClone(existing);
  const draft = applyImportedAnswerKey(readableKey(), existing);
  assert.equal(draft.questions[0].answer, "ج");
  assert.equal(draft.questions[1].answer, "یک، چهار");
  assert.equal(draft.questions[2].answer, "پاسخ رونویسی‌شدهٔ معلم");
  for (const [index, updated] of draft.questions.entries()) {
    const original = before[index];
    assert.equal(updated.id, original.id);
    assert.equal(updated.prompt, original.prompt);
    assert.equal(updated.maxScore, original.maxScore);
    assert.deepEqual(updated.options, original.options);
    assert.deepEqual(updated.acceptedAnswers, original.acceptedAnswers);
    assert.deepEqual(updated.rubric, original.rubric);
  }
});

test("a printed score follows its linked answer, but an absent score never replaces the teacher's value", () => {
  const existing = questions();
  const extracted = answerKeyImportResultSchema.parse({
    answers: [
      { questionNumber: 1, answer: "", selectedOptions: [3], maxScore: 5, complete: true, issues: [] },
      { questionNumber: 2, answer: "", selectedOptions: [1, 4], maxScore: null, complete: true, issues: [] },
      { questionNumber: 3, answer: "پاسخ صریح", selectedOptions: [], maxScore: null, complete: true, issues: [] },
    ],
    warnings: [],
  });
  const draft = applyImportedAnswerKey(extracted, existing);
  assert.equal(draft.questions[0].answer, "ج");
  assert.equal(draft.questions[0].maxScore, 5, "an explicitly printed score is transcribed with its answer");
  assert.equal(draft.questions[1].maxScore, 2, "no score on the source leaves the teacher's existing score untouched");
  assert.equal(draft.questions[2].maxScore, 2);
  assert.deepEqual(draft.questions[0].rubric, existing[0].rubric, "no detailed rubric is invented or rewritten");
});

test("explicit per-part scores from a separate key populate rubric and remain tied to their printed question", () => {
  const existing = [question(4, "short_answer")];
  existing[0].maxScore = 2;
  const extracted = answerKeyImportResultSchema.parse({
    answers: [{
      questionNumber: 4,
      answer: "پاسخ مرجع خوانده‌شده",
      selectedOptions: [],
      maxScore: "۲",
      rubric: [
        { label: "فرمول", description: "نوشتن رابطهٔ درست", points: "۰٫۵" },
        { label: "جایگذاری", description: "قرار دادن عددها", points: 0.5 },
        { label: "نتیجه", description: "عدد نهایی", points: 1 },
      ],
      complete: true,
      issues: [],
    }],
    warnings: [],
  });
  const draft = applyImportedAnswerKey(extracted, existing);
  assert.equal(draft.questions[0].answer, "پاسخ مرجع خوانده‌شده");
  assert.equal(draft.questions[0].maxScore, 2);
  assert.deepEqual(draft.questions[0].rubric.map(({ label, description, points }) => ({ label, description, points })), [
    { label: "فرمول", description: "نوشتن رابطهٔ درست", points: 0.5 },
    { label: "جایگذاری", description: "قرار دادن عددها", points: 0.5 },
    { label: "نتیجه", description: "عدد نهایی", points: 1 },
  ]);
  assert.ok(draft.questions[0].rubric.every((criterion) => criterion.id && criterion.id !== existing[0].rubric[0].id));
  assert.deepEqual(draft.warnings, [], "matching total and criterion points need no warning");
});

test("a visible rubric is kept and a mismatch with the total is surfaced instead of discarded", () => {
  const existing = [question(3, "short_answer")];
  const extracted = answerKeyImportResultSchema.parse({
    answers: [{
      questionNumber: 3,
      answer: "پاسخ",
      selectedOptions: [],
      maxScore: 3,
      rubric: [{ label: "بخش اول", description: "شرط خوانده‌شده", points: 2 }],
      complete: true,
      issues: [],
    }],
    warnings: [],
  });
  const draft = applyImportedAnswerKey(extracted, existing);
  assert.equal(draft.questions[0].rubric[0].points, 2, "the model-observed criterion is preserved for teacher review");
  assert.equal(draft.questions[0].maxScore, 3);
  assert.ok(draft.warnings.some((warning) => /جمع بارم تفصیلی \(2\) با نمرهٔ کل \(3\)/.test(warning)));
});

test("a combined import links keys by unique printed numbers, not renumbered draft rows", () => {
  const existing = [question(1, "short_answer"), question(2, "short_answer")];
  const extracted = answerKeyImportResultSchema.parse({
    answers: [
      { questionNumber: 1, answer: "پاسخ چاپی سؤال ۱", selectedOptions: [], complete: true, issues: [] },
      { questionNumber: 3, answer: "پاسخ چاپی سؤال ۳", selectedOptions: [], complete: true, issues: [] },
    ],
    warnings: [],
  });
  const draft = applyImportedAnswerKey(extracted, existing, { allowPartial: true, sourceQuestionNumbers: [1, 3] });
  assert.deepEqual(draft.questions.map((item) => item.number), [1, 2], "visible draft numbering stays sequential");
  assert.deepEqual(draft.questions.map((item) => item.answer), ["پاسخ چاپی سؤال ۱", "پاسخ چاپی سؤال ۳"]);
  assert.deepEqual(draft.warnings, []);
});

test("partial combined keys remain reviewable and never shift or invent missing answers", () => {
  const existing = [question(1, "short_answer"), question(2, "short_answer")];
  const extracted = answerKeyImportResultSchema.parse({
    answers: [{ questionNumber: 3, answer: "پاسخ چاپی سؤال ۳", selectedOptions: [], complete: true, issues: [] }],
    warnings: [],
  });
  const draft = applyImportedAnswerKey(extracted, existing, { allowPartial: true, sourceQuestionNumbers: [1, 3] });
  assert.equal(draft.questions[0].answer, "پاسخ قبلی که نباید به مدل داده شود", "a missing key leaves the row untouched");
  assert.equal(draft.questions[1].answer, "پاسخ چاپی سؤال ۳", "Q3 goes to the second displayed row, not displayed Q3");
  assert.ok(draft.warnings.some((warning) => warning.includes("سؤال 1") && warning.includes("ردیف کلید")));
  assert.throws(() => applyImportedAnswerKey(extracted, existing, { sourceQuestionNumbers: [1, 3] }), /ردیف کلید/,
    "the standalone key-only flow remains strict unless partial review was explicitly requested");
});

test("duplicate source numbers are not used to attach a key to either draft row", () => {
  const existing = [question(1, "short_answer"), question(2, "short_answer")];
  const extracted = answerKeyImportResultSchema.parse({
    answers: [{ questionNumber: 1, answer: "پاسخ حدسی ممنوع", selectedOptions: [], complete: true, issues: [] }],
    warnings: [],
  });
  const draft = applyImportedAnswerKey(extracted, existing, { allowPartial: true, sourceQuestionNumbers: [1, 1] });
  assert.deepEqual(draft.questions.map((item) => item.answer), [
    "پاسخ قبلی که نباید به مدل داده شود",
    "پاسخ قبلی که نباید به مدل داده شود",
  ]);
  assert.ok(draft.warnings.some((warning) => warning.includes("تکراری")));
});

test("a multi-image answer-key response can preserve valid rows while dropping malformed rows", () => {
  const salvaged = salvageAnswerKeyImport({
    answers: [
      { questionNumber: 1, answer: "پاسخ خوانا", selectedOptions: [], complete: true, issues: [] },
      { questionNumber: "2", answer: "غیرمعتبر", selectedOptions: [], complete: true, issues: [] },
    ],
    warnings: [],
  }, { allowEmptyBatch: true });
  assert.deepEqual(salvaged.result?.answers.map((answer) => answer.questionNumber), [1]);
  assert.equal(salvaged.dropped, 1);
  assert.ok(salvaged.result?.warnings.some((warning) => warning.includes("ساختار کامل")));
  const empty = salvageAnswerKeyImport({ answers: [], warnings: [] }, { allowEmptyBatch: true });
  assert.deepEqual(empty.result?.answers, []);
  assert.ok(empty.result?.warnings.some((warning) => warning.includes("دسته‌های دیگر")));
  assert.equal(salvageAnswerKeyImport({ answers: [], warnings: [] }).result, null, "a single empty key read remains strict");
});

test("an absent or incomplete wizard question list is not a prerequisite for reading the key", () => {
  const placeholder = question(1, "short_answer");
  placeholder.prompt = "   ";
  assert.deepEqual(getAnswerKeyQuestionMap([]), []);
  assert.deepEqual(getAnswerKeyQuestionMap([placeholder]), [], "the wizard's initial empty question row is not a map");
  const missingOptions = question(1, "multiple_choice", ["الف", " "]);
  assert.deepEqual(getAnswerKeyQuestionMap([missingOptions]), [], "an incomplete question set is stored as a detached key instead of rejected");
  const keyCreated = question(1, "multiple_choice", ["گزینهٔ الف", "گزینهٔ ب", "گزینهٔ ج", "گزینهٔ د"]);
  keyCreated.promptUnavailable = true;
  assert.deepEqual(getAnswerKeyQuestionMap([keyCreated]), [], "a row built from a key-only import is not mistaken for a real question map on retry");
  const complete = questions();
  assert.deepEqual(getAnswerKeyQuestionMap(complete), complete);
});

test("a standalone key can be transcribed with no question sheet or pre-imported questions", () => {
  const prompt = buildAnswerKeyImportPrompt(JSON.stringify([{ file: 1, role: "فقط کلید/پاسخ معلم" }]), []);
  assert.match(prompt, /هیچ فایل سؤال یا نقشه‌ای وجود ندارد/);
  assert.match(prompt, /مستقل و فقط با شمارهٔ چاپ‌شدهٔ کلید/);
  assert.doesNotMatch(prompt, /صورت و پاسخ قبلی/);
  const detached = answerKeyImportResultSchema.parse({
    answers: [{
      questionNumber: 7,
      answer: "ب",
      selectedOptions: [],
      maxScore: "۲",
      rubric: [{ label: "بخش اول", description: "توضیح خوانده‌شده", points: "۰٫۵" }],
      complete: true,
      issues: [],
    }],
    warnings: [],
  });
  assert.deepEqual(detached.answers[0], {
    questionNumber: 7,
    answer: "ب",
    selectedOptions: [],
    maxScore: 2,
    rubric: [{ label: "بخش اول", description: "توضیح خوانده‌شده", points: 0.5 }],
    complete: true,
    issues: [],
  }, "numbered answers, total score and explicit criterion points survive without question objects");
});

test("answer-key import preserves decimal and fractional rubric points", () => {
  const parsed = answerKeyImportResultSchema.parse({
    answers: [{
      questionNumber: 9,
      answer: "پاسخ مرجع",
      selectedOptions: [],
      maxScore: "۱,۷۵",
      rubric: [
        { label: "نیم", description: "نیم‌نمرهٔ صریح", points: "½" },
        { label: "کسر ساده", description: "یک دوم", points: "١/٢" },
        { label: "کسر مخلوط", description: "یک و نیم", points: "۱ ۱/۲" },
        { label: "کسر چسبیده", description: "یک و نیم", points: "1½" },
      ],
      complete: true,
      issues: [],
    }],
    warnings: [],
  });
  assert.equal(parsed.answers[0].maxScore, 1.75);
  assert.deepEqual(parsed.answers[0].rubric.map((criterion) => criterion.points), [0.5, 0.5, 1.5, 1.5]);
});

test("answer-key prompts can use original numbers and text-layer evidence without exposing old answers", () => {
  const existing = questions();
  const prompt = buildAnswerKeyImportPrompt(
    JSON.stringify([{ file: 1, role: "فقط کلید/پاسخ معلم" }]),
    existing,
    { questionNumbers: [4, 7, 12], textDocument: "— صفحهٔ ۴ — پاسخ سؤال چهارم" },
  );
  assert.match(prompt, /"number":4/);
  assert.match(prompt, /"number":7/);
  assert.match(prompt, /متن دقیق استخراج‌شده/);
  assert.match(prompt, /پاسخ سؤال چهارم/);
  assert.ok(!prompt.includes(existing[0].prompt));
  assert.ok(!prompt.includes(existing[0].answer));
  assert.throws(
    () => buildAnswerKeyImportPrompt("[]", existing, { questionNumbers: [1] }),
    /printed question-number map must match/,
  );
});

test("ambiguous, missing or contradictory separate keys are rejected without partial application", () => {
  const multiple = readableKey();
  multiple.answers[0].selectedOptions = [1, 2];
  assert.throws(() => applyImportedAnswerKey(multiple, questions()), (error) => error instanceof QuestionImportValidationError && /بیش از یک گزینه/.test(error.message));

  const outOfRange = readableKey();
  outOfRange.answers[0].selectedOptions = [5];
  assert.throws(() => applyImportedAnswerKey(outOfRange, questions()), /خارج از گزینه‌های سؤال/);

  const missing = readableKey();
  missing.answers = missing.answers.slice(0, 2);
  assert.throws(() => applyImportedAnswerKey(missing, questions()), /سؤال 3: ردیف کلید/);

  const unclear = readableKey();
  unclear.answers[1].complete = false;
  unclear.answers[1].issues = ["دو علامت پاک‌شده همپوشانی دارند."];
  assert.throws(() => applyImportedAnswerKey(unclear, questions()), /کامل و روشن خوانده نشده/);
});

test("separate-key prompt contains no previous answer or question text and explicitly reads filled marks", () => {
  const existing = questions();
  const prompt = buildAnswerKeyImportPrompt(JSON.stringify([{ file: 1, role: "فقط کلید/پاسخ معلم" }]), existing);
  assert.match(prompt, /بدون صورت و پاسخ قبلی/);
  assert.match(prompt, /حل نکن/);
  assert.match(prompt, /نمرهٔ کلِ صریح/);
  assert.match(prompt, /معیارِ بارمِ صریح/);
  assert.match(prompt, /rubric باید تمام بخش‌های نمره‌دارِ صریح را جداگانه داشته باشد/);
  assert.doesNotMatch(prompt, /هیچ متن، نمره یا بارمی تولید نکن/);
  assert.ok(!prompt.includes(existing[0].prompt));
  assert.ok(!prompt.includes(existing[0].answer));
  assert.ok(prompt.includes("optionCount"));
});
