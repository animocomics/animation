import assert from "node:assert/strict";
import test from "node:test";
import { deterministicObjectiveScore, mergeIdentityObservations, mergeVerifiedResult, normalizeGradingResult } from "../lib/server/normalize";
import { gradeRequestSchema, modelResultSchema } from "../lib/server/grading-schema";
import type { GradeApiRequest, Question } from "../lib/types";
import { normalizeAnswer } from "../lib/utils";

const mcq: Question = {
  id: "q1",
  number: 1,
  type: "multiple_choice",
  prompt: "کدام اندامک؟",
  maxScore: 2,
  answer: "میتوکندری",
  options: ["هسته", "میتوکندری", "ریبوزوم", "گلژی"],
  acceptedAnswers: [],
  partialCredit: false,
  errorCarriedForward: false,
  rubric: [{ id: "r1", label: "پاسخ صحیح", description: "انتخاب میتوکندری", points: 2 }],
};

const essay: Question = {
  id: "q2",
  number: 2,
  type: "essay",
  prompt: "توضیح دهید.",
  maxScore: 3,
  answer: "پاسخ مرجع",
  options: [],
  acceptedAnswers: [],
  partialCredit: true,
  errorCarriedForward: false,
  rubric: [{ id: "r2", label: "مفهوم", description: "شرح مفهوم", points: 3 }],
};

const request: GradeApiRequest = {
  examId: "exam_test",
  submissionId: "submission_test",
  exam: {
    title: "آزمون",
    subject: "زیست",
    passScore: 2.5,
    settings: { gradingMode: "fast", reviewThreshold: 0.8, anonymize: true, requireApproval: true, instructions: "" },
    questions: [mcq, essay],
  },
  student: { name: "دانش‌آموز", code: "1" },
  files: [{ name: "sheet.png", type: "image/png", data: "aGVsbG8=" }],
};

function rawModelResult() {
  return modelResultSchema.parse({
    detectedStudentName: "سارا محمدی",
    detectedStudentCode: " ۹۸۱۲۴ ",
    detectedClassName: "یازدهم الف",
    detectedSchoolName: "دبیرستان نمونه",
    detectedTeacherName: "خانم رضایی",
    detectedExamTitle: "آزمون نوبت اول",
    detectedSubject: "زیست‌شناسی",
    detectedExamDate: "۱۴۰۵/۰۸/۱۴",
    identityConfidence: 0.91,
    summary: "خلاصه",
    strengths: ["نکته قوت"],
    improvements: ["بهبود"],
    overallConfidence: 0.72,
    questions: [
      {
        questionId: "q1",
        transcript: "گزینهٔ ۲ — میتوکندری",
        extractedAnswer: "گزینهٔ ۲ — میتوکندری",
        score: 0,
        maxScore: 2,
        confidence: 0.95,
        needsReview: false,
        rationale: "انتخاب گزینه",
        evidence: { page: 1, excerpt: "میتوکندری" },
        criteria: [{ criterionId: "r1", score: 0, maxScore: 2, note: "بررسی شد" }],
        flags: [],
      },
      {
        questionId: "q2",
        transcript: "پاسخ تشریحی",
        extractedAnswer: "پاسخ تشریحی",
        score: 99,
        maxScore: 3,
        confidence: 0.5,
        needsReview: false,
        rationale: "ارزیابی تشریحی",
        evidence: { page: null, excerpt: "پاسخ" },
        criteria: [{ criterionId: "r2", score: 99, maxScore: 3, note: "بیش از سقف" }],
        flags: [],
      },
    ],
    flags: [{ type: "other", severity: "info", message: "یادداشت", questionId: "", page: null }],
  });
}

test("Persian and Arabic answer normalization is stable", () => {
  assert.equal(normalizeAnswer("  ياختهٔ ۱۲۳\u200c "), "یاخته 123");
  assert.equal(normalizeAnswer("كَلفُظ"), "کلفظ");
  assert.equal(normalizeAnswer("درست،"), "درست");
});

test("objective scoring uses the answer key and detects ambiguity", () => {
  assert.deepEqual(deterministicObjectiveScore(mcq, "گزینه ۲ — میتوکندری").score, 2);
  assert.equal(deterministicObjectiveScore(mcq, "هسته").score, 0);
  assert.equal(deterministicObjectiveScore(mcq, "گزینه ۲").score, 2, "a filled bubble reported only by number must map to the same option");
  assert.equal(deterministicObjectiveScore(mcq, "ب").score, 2, "a filled bubble reported only by Persian option label must map to the same option");
  assert.equal(deterministicObjectiveScore(mcq, "الف").score, 0);
  assert.equal(deterministicObjectiveScore(mcq, "گزینه ۸").ambiguous, true);
  assert.equal(deterministicObjectiveScore(mcq, "۱، ۲").ambiguous, true);
  assert.equal(deterministicObjectiveScore(mcq, "هسته و میتوکندری").ambiguous, true);
  const fill = { ...mcq, id: "fill", type: "fill_blank" as const, answer: "سلول", acceptedAnswers: ["یاخته"] };
  assert.equal(deterministicObjectiveScore(fill, "ياخته").score, 2);
});

test("source-file evidence is preserved only when it maps to an uploaded file", () => {
  const raw = rawModelResult();
  const withSource = {
    ...raw,
    questions: raw.questions.map((question) => question.questionId === "q1"
      ? { ...question, evidence: { ...question.evidence, fileIndex: 2 } }
      : question),
  };
  const twoFiles = { ...request, files: [...request.files, { name: "page-2.png", type: "image/png" as const, data: "aGVsbG8=" }] };
  const mapped = normalizeGradingResult(withSource, twoFiles, "openai", "gpt-4.1", { inputTokens: 1, outputTokens: 1 });
  assert.equal(mapped.questions[0].evidence.fileIndex, 2);

  const outOfRange = normalizeGradingResult(withSource, request, "openai", "gpt-4.1", { inputTokens: 1, outputTokens: 1 });
  assert.equal(outOfRange.questions[0].evidence.fileIndex, null, "a model cannot direct the teacher to a nonexistent upload");
});

test("multiple response partial credit penalizes wrong selections without going below zero", () => {
  const multiple: Question = { ...mcq, type: "multiple_response", answer: "هسته، میتوکندری", partialCredit: true };
  assert.equal(deterministicObjectiveScore(multiple, "هسته، میتوکندری").score, 2);
  assert.equal(deterministicObjectiveScore(multiple, "۱، ۲").score, 2);
  assert.equal(deterministicObjectiveScore(multiple, "الف").score, 1);
  assert.equal(deterministicObjectiveScore(multiple, "۱، ۹").ambiguous, true);
  assert.equal(deterministicObjectiveScore(multiple, "هسته").score, 1);
  assert.equal(deterministicObjectiveScore(multiple, "هسته، ریبوزوم، گلژی").score, 0);
});

test("server normalizes scores, recomputes totals, keeps identity separate and flags low confidence", () => {
  const result = normalizeGradingResult(rawModelResult(), request, "openai", "gpt-4.1", { inputTokens: 10, outputTokens: 5 });
  assert.equal(result.questions[0].score, 2, "objective key must override the model score");
  assert.equal(result.questions[1].score, 3, "score must be clamped to the question maximum");
  assert.equal(result.questions[1].criteria[0].score, 3, "criterion score must be clamped");
  assert.equal(result.totalScore, 5);
  assert.equal(result.maxScore, 5);
  assert.equal(result.percentage, 100);
  assert.equal(result.detectedStudentName, "سارا محمدی");
  assert.equal(result.detectedStudentCode, "۹۸۱۲۴");
  assert.equal(result.detectedClassName, "یازدهم الف");
  assert.equal(result.detectedSchoolName, "دبیرستان نمونه");
  assert.equal(result.detectedTeacherName, "خانم رضایی");
  assert.equal(result.detectedExamTitle, "آزمون نوبت اول");
  assert.equal(result.detectedSubject, "زیست‌شناسی");
  assert.equal(result.detectedExamDate, "۱۴۰۵/۰۸/۱۴");
  assert.equal(result.identityConfidence, 0.91);
  assert.ok(result.questions[1].needsReview);
  assert.ok(result.flags.some((flag) => flag.type === "low_confidence" && flag.questionId === "q2"));
  assert.equal(result.usage.inputTokens, 10);
});

test("header fields survive a blank audit and conflicting student identities are left unresolved", () => {
  const initial = rawModelResult();
  const blankAudit = modelResultSchema.parse({
    ...initial,
    detectedStudentName: "",
    detectedStudentCode: "",
    detectedClassName: "",
    detectedSchoolName: "",
    detectedTeacherName: "",
    detectedExamTitle: "",
    detectedSubject: "",
    detectedExamDate: "",
    identityConfidence: 0,
  });
  const preserved = mergeVerifiedResult(initial, blankAudit);
  assert.equal(preserved.detectedStudentName, "سارا محمدی");
  assert.equal(preserved.detectedStudentCode, "۹۸۱۲۴", "identity fields are normalized before persistence");
  assert.equal(preserved.detectedSchoolName, "دبیرستان نمونه");
  assert.equal(preserved.detectedExamDate, "۱۴۰۵/۰۸/۱۴");

  const conflictingAudit = modelResultSchema.parse({ ...blankAudit, detectedStudentName: "مریم احمدی", identityConfidence: 0.96 });
  const merged = mergeVerifiedResult(initial, conflictingAudit);
  assert.equal(merged.detectedStudentName, "", "a conflict must not be resolved by guessing which model pass is right");
  assert.equal(merged.identityConfidence, 0, "a student-identity conflict must block automatic roster matching");
  assert.ok(merged.flags.some((flag) => flag.type === "ambiguous" && /نام دانش‌آموز/.test(flag.message)));

  const acrossPageGroups = mergeIdentityObservations([initial, blankAudit]);
  assert.equal(acrossPageGroups.fields.detectedTeacherName, "خانم رضایی");
  assert.deepEqual(acrossPageGroups.conflicts, []);
});

test("fractional criterion allocations remain explicit and inconsistent totals require review", () => {
  const fractionalQuestion: Question = {
    ...essay,
    maxScore: 1,
    rubric: [
      { id: "formula", label: "فرمول", description: "نوشتن فرمول صحیح", points: 0.5 },
      { id: "calculation", label: "محاسبه", description: "انجام محاسبه", points: 0.5 },
    ],
  };
  const raw = rawModelResult();
  raw.questions = [{
    ...raw.questions[1],
    score: 0.5,
    maxScore: 1,
    confidence: 0.95,
    criteria: [
      { criterionId: "formula", score: 0.5, maxScore: 0.5, note: "فرمول درست است" },
      { criterionId: "calculation", score: 0, maxScore: 0.5, note: "محاسبه کامل نیست" },
    ],
  }];
  const fractionalRequest = { ...request, exam: { ...request.exam, questions: [fractionalQuestion] } };
  const result = normalizeGradingResult(raw, fractionalRequest, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(result.questions[0].criteria[0].score, 0.5);
  assert.equal(result.questions[0].score, 0.5);
  assert.equal(result.questions[0].needsReview, false);
  raw.questions[0].score = 1;
  const mismatch = normalizeGradingResult(raw, fractionalRequest, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(mismatch.questions[0].score, 0.5, "the verified criterion sum, not a conflicting aggregate, is the computed question score");
  assert.equal(mismatch.questions[0].needsReview, true, "a contradictory model total still raises a review flag");
  assert.ok(mismatch.flags.some((flag) => flag.type === "rubric_mismatch" && /با جمع معیارها برابر نبود/.test(flag.message)));
});

test("a rubric whose defined points do not add up to the question maximum is held for review", () => {
  const inconsistentQuestion: Question = {
    ...essay,
    maxScore: 2,
    rubric: [
      { id: "method", label: "روش", description: "روش حل", points: 0.5 },
      { id: "result", label: "پاسخ", description: "نتیجه", points: 0.5 },
    ],
  };
  const raw = rawModelResult();
  raw.questions = [{
    ...raw.questions[1],
    score: 1,
    maxScore: 2,
    confidence: 0.95,
    criteria: [
      { criterionId: "method", score: 0.5, maxScore: 0.5, note: "روش درست است" },
      { criterionId: "result", score: 0.5, maxScore: 0.5, note: "پاسخ درست است" },
    ],
  }];
  const inconsistentRequest = { ...request, exam: { ...request.exam, passScore: 0, questions: [inconsistentQuestion] } };
  const result = normalizeGradingResult(raw, inconsistentRequest, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });

  assert.equal(result.questions[0].score, 0, "a broken rubric definition must not produce an authoritative partial mark");
  assert.deepEqual(result.questions[0].criteria.map((criterion) => criterion.score), [0, 0]);
  assert.equal(result.questions[0].needsReview, true);
  assert.ok(result.flags.some((flag) => flag.type === "rubric_mismatch" && /تعریف ریزبارم/.test(flag.message)));
});

test("a total-only model answer cannot silently replace a missing criterion breakdown", () => {
  const raw = rawModelResult();
  raw.questions[1].score = 2.5;
  raw.questions[1].criteria = [];
  const result = normalizeGradingResult(raw, request, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(result.questions[1].score, 0, "missing criterion scores are not guessed from the overall score");
  assert.equal(result.questions[1].criteria[0].score, 0);
  assert.equal(result.questions[1].needsReview, true);
  assert.ok(result.flags.some((flag) => flag.type === "rubric_mismatch" && /تا تکمیل ریزبارم نمره صادر نشد/.test(flag.message)));
});

test("a missing model question never disappears silently", () => {
  const raw = rawModelResult();
  raw.questions = raw.questions.slice(0, 1);
  const result = normalizeGradingResult(raw, request, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(result.questions.length, 2);
  assert.equal(result.questions[1].score, 0);
  assert.equal(result.questions[1].needsReview, true);
  assert.ok(result.flags.some((flag) => flag.type === "rubric_mismatch" && flag.severity === "critical"));
});

test("a key-only open response without explicit criteria is routed to teacher review, never model-scored", () => {
  const question: Question = {
    ...essay,
    prompt: "صورت سؤال در فایل‌های ارسالی موجود نیست.",
    promptUnavailable: true,
    answerKeyNeedsReview: false,
    answerKeyReviewNote: undefined,
    rubric: [],
  };
  const raw = rawModelResult();
  raw.questions = [{
    ...raw.questions[1],
    score: 2.75,
    maxScore: 3,
    confidence: 0.98,
    transcript: "پاسخ روان و مرتبط",
    extractedAnswer: "پاسخ روان و مرتبط",
    criteria: [],
  }];
  const keyOnlyRequest = { ...request, exam: { ...request.exam, passScore: 0, questions: [question] } };
  const result = normalizeGradingResult(raw, keyOnlyRequest, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(result.questions[0].score, 0);
  assert.equal(result.questions[0].needsReview, true);
  assert.ok(result.flags.some((flag) => flag.type === "rubric_mismatch" && flag.questionId === question.id));
  assert.match(result.questions[0].rationale, /معیار صریح/);

  const promptAddedButNoRubric = { ...question, promptUnavailable: false, answerKeyRequiresRubric: true };
  const stillHeld = normalizeGradingResult(raw, { ...keyOnlyRequest, exam: { ...keyOnlyRequest.exam, questions: [promptAddedButNoRubric] } }, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(stillHeld.questions[0].score, 0, "typing a missing question statement does not invent the absent marking criteria");
  assert.equal(stillHeld.questions[0].needsReview, true);
});

test("an objective key-only question can use an explicit option label, but an uncertain key cannot", () => {
  const question: Question = {
    ...mcq,
    prompt: "صورت سؤال در فایل‌های ارسالی موجود نیست.",
    promptUnavailable: true,
    answer: "گزینهٔ ب",
    options: ["گزینهٔ الف", "گزینهٔ ب", "گزینهٔ ج", "گزینهٔ د"],
    rubric: [],
  };
  const raw = rawModelResult();
  raw.questions = [{
    ...raw.questions[0],
    transcript: "خانهٔ گزینهٔ ب پر شده است.",
    extractedAnswer: "ب",
    score: 0,
    confidence: 0.98,
    criteria: [],
  }];
  const keyOnlyRequest = { ...request, exam: { ...request.exam, passScore: 0, questions: [question] } };
  const scored = normalizeGradingResult(raw, keyOnlyRequest, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(scored.questions[0].score, 2, "an exact, clearly read objective key remains deterministic without a question stem");
  assert.equal(scored.questions[0].needsReview, false);

  const uncertainQuestion = { ...question, answerKeyNeedsReview: true, answerKeyReviewNote: "علامت کلید مبهم است." };
  const held = normalizeGradingResult(raw, { ...keyOnlyRequest, exam: { ...keyOnlyRequest.exam, questions: [uncertainQuestion] } }, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(held.questions[0].score, 0);
  assert.equal(held.questions[0].needsReview, true);
  assert.ok(held.flags.some((flag) => flag.type === "ambiguous" && /علامت کلید مبهم/.test(flag.message)));
});

test("grade requests accept owned stored-file references and blank student identity", () => {
  const storedFile = gradeRequestSchema.parse({ ...request, files: [{ storedId: "file_1", name: "sheet.png", type: "image/png" }] });
  assert.equal(storedFile.files[0].storedId, "file_1");
  assert.equal(storedFile.files[0].data, undefined);
  assert.throws(() => gradeRequestSchema.parse({ ...request, files: [{ name: "missing.png", type: "image/png" }] }));

  const nameless = gradeRequestSchema.parse({ ...request, student: { name: "", code: "" }, files: [{ storedId: "file_nameless", name: "nameless.png", type: "image/png" }] });
  assert.equal(nameless.student.name, "");
  assert.equal(nameless.student.code, "");
});

test("uncertain or illegible model content cannot keep an authoritative score", () => {
  const raw = rawModelResult();
  raw.questions[0].needsReview = true;
  raw.questions[1].needsReview = true;
  raw.questions[1].transcript = "[ناخوانا]";
  raw.questions[1].extractedAnswer = "[ناخوانا]";
  raw.questions[1].score = 3;
  raw.questions[1].criteria[0].score = 3;
  const result = normalizeGradingResult(raw, request, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(result.questions[0].score, 0, "even an exact-looking extraction must not win over an explicit review flag");
  assert.equal(result.questions[1].score, 0);
  assert.equal(result.questions[1].criteria[0].score, 0);
  assert.equal(result.questions[1].needsReview, true);
  assert.ok(result.flags.some((flag) => flag.type === "illegible" && flag.questionId === "q2"));
  assert.match(result.questions[1].rationale, /نمرهٔ خودکار صفر/);
});

test("scores close to the pass boundary are routed to the teacher", () => {
  const raw = rawModelResult();
  raw.questions = raw.questions.slice(0, 1);
  raw.questions[0].extractedAnswer = "هسته";
  raw.questions[0].transcript = "هسته";
  const singleQuestionRequest = { ...request, exam: { ...request.exam, questions: [mcq], passScore: 0.5 } };
  const result = normalizeGradingResult(raw, singleQuestionRequest, "openai", "gpt-4.1", { inputTokens: 0, outputTokens: 0 });
  assert.equal(result.totalScore, 0);
  assert.ok(result.flags.some((flag) => flag.type === "grade_boundary"));
});
