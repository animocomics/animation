import assert from "node:assert/strict";
import test from "node:test";
import { buildGradingPrompt, salvageGradingAnswer } from "../lib/server/providers";
import { normalizeGradingResult } from "../lib/server/normalize";
import type { GradeApiRequest } from "../lib/types";

/*
 * A cut answer, and a continued one.
 *
 * Two failures make a small model look broken when the request was simply too big for it:
 *
 *  - its answer is truncated mid-JSON by the output budget, and the whole reply is thrown away;
 *  - its continuation call is asked about the same questions again, so it spends the short budget
 *    re-answering what it already answered.
 *
 * These tests pin both down without a vendor: one parses a genuinely cut string, the other reads the
 * prompt that a continuation call would send.
 */

const question = (index: number) => ({
  questionId: `q${index}`,
  transcript: `رونوشت پاسخ ${index}`,
  extractedAnswer: `پاسخ ${index}`,
  score: 1,
  maxScore: 2,
  confidence: 0.9,
  needsReview: false,
  rationale: `سؤال ${index} سنجیده شد`,
  evidence: { page: 1, excerpt: `شاهد ${index}` },
  criteria: [{ criterionId: `c${index}`, score: 1, maxScore: 2, note: "نیمه" }],
  flags: [],
});

const envelope = (count: number) => JSON.stringify({
  detectedStudentName: "زهرا نمونه",
  detectedStudentCode: "۱۲۰",
  detectedClassName: "دهم الف",
  identityConfidence: 0.7,
  summary: "خوانش بخشی از برگه",
  strengths: ["دست‌خط روشن"],
  improvements: ["پاسخ کامل‌تر"],
  overallConfidence: 0.8,
  questions: Array.from({ length: count }, (_, index) => question(index + 1)),
  flags: [],
});

/** Cuts a finished answer where a token limit would: in the middle of a later question. */
function cutAfter(text: string, questions: number): string {
  const items = text.split('{"questionId"');
  return `${items.slice(0, questions + 1).join('{"questionId"')}{"questionId":"q${questions + 1}","transc`;
}

test("a complete answer is not touched by the salvage path", () => {
  assert.equal(salvageGradingAnswer(envelope(3)), null);
});

test("a cut answer keeps the questions it finished, and says how many", () => {
  const cut = cutAfter(envelope(6), 3);
  const salvaged = salvageGradingAnswer(cut);
  assert.ok(salvaged, "three complete questions are still a result");
  assert.equal(salvaged.saved, 3);
  assert.deepEqual(salvaged.result.questions.map((item) => item.questionId), ["q1", "q2", "q3"]);
  /* The envelope arrived whole and is read, not invented. */
  assert.equal(salvaged.result.detectedStudentName, "زهرا نمونه");
  assert.equal(salvaged.result.identityConfidence, 0.7);
});

test("a brace inside a Persian rationale does not end the question early", () => {
  const withBrace = envelope(2).replace("سؤال 1 سنجیده شد", "سؤال 1 {نیمه} سنجیده شد }");
  /* Cut inside a third question, so both complete ones are before the cut and the brace in the first
   * one's rationale is exactly what a naive brace counter would trip on. */
  const cut = `${withBrace.slice(0, withBrace.lastIndexOf("}"))},{"questionId":"q3","transc`;
  const salvaged = salvageGradingAnswer(cut);
  assert.ok(salvaged);
  assert.deepEqual(salvaged.result.questions.map((item) => item.questionId), ["q1", "q2"]);
  assert.match(salvaged.result.questions[0].rationale, /نیمه/);
});

test("nothing complete means no result, so the caller still fails honestly", () => {
  /* Half of one question is not an answer. Returning a result here would put a zero on a question
   * nobody managed to grade. */
  assert.equal(salvageGradingAnswer('{"detectedStudentName":"x","questions":[{"questionId":"q1","transc'), null);
  assert.equal(salvageGradingAnswer("not json at all"), null);
});

const request = (questions: number): GradeApiRequest => ({
  examId: "exam_1",
  submissionId: "sub_1",
  exam: {
    title: "آزمون ریاضی",
    subject: "ریاضی",
    passScore: 10,
    settings: { gradingMode: "balanced", reviewThreshold: 0.7, anonymize: false, requireApproval: true, instructions: "" },
    questions: Array.from({ length: questions }, (_, index) => ({
      id: `q${index + 1}`,
      number: index + 1,
      type: "short_answer" as const,
      prompt: `سؤال ${index + 1}`,
      maxScore: 2,
      answer: "۲",
      options: [],
      acceptedAnswers: [],
      partialCredit: false,
      errorCarriedForward: false,
      rubric: [{ id: `c${index + 1}`, label: "درستی", description: "", points: 2 }],
    })),
  },
  student: { name: "زهرا نمونه", code: "۱۲۰" },
  files: [{ name: "sheet.jpg", type: "image/jpeg", data: "" }],
});

test("a continuation call asks only for what is left, and says so", () => {
  const full = request(4);
  const partial = {
    ...full,
    exam: { ...full.exam, questions: full.exam.questions.slice(0, 4) },
  };
  const draft = JSON.parse(envelope(4)) as Parameters<typeof buildGradingPrompt>[1];
  const prompt = buildGradingPrompt(partial, draft, ["q1", "q2", "q3", "q4"], "continue", ["q1", "q2"]);
  /* q1 and q2 were answered and are not asked again. */
  assert.ok(!prompt.includes('"id":"q1"'));
  assert.ok(prompt.includes('"id":"q3"'));
  assert.ok(prompt.includes('"id":"q4"'));
  assert.match(prompt, /ادامهٔ همان تصحیح/);
});

test("a fresh split call still asks for its own subset only", () => {
  const full = request(4);
  const prompt = buildGradingPrompt(full, undefined, ["q3"]);
  assert.ok(prompt.includes('"id":"q3"'));
  assert.ok(!prompt.includes('"id":"q1"'));
  assert.match(prompt, /بخشی از یک تصحیح/);
});

/*
 * The scope rule, which cost a real run its correctness.
 *
 * A split call answers a subset of the questions. Normalising it against the whole exam makes the
 * normaliser report every question it was not asked as "the model returned nothing" — a critical
 * flag, a zero, and, in a nine-question sheet split three ways, twenty-seven such flags. The answer
 * was fine; the question was answered by a different call.
 */
test("a split answer is graded against its own questions, not the whole sheet", () => {
  const exam = request(6);
  const narrow = (ids: string[]) => ({ ...exam, exam: { ...exam.exam, questions: exam.exam.questions.filter((q) => ids.includes(q.id)) } });
  const answer = JSON.parse(envelope(2)) as unknown as { questions: unknown[] };
  /* The call was asked for q1 and q2 only, and answered both. */
  const call = { ...(answer as object), questions: (answer.questions as Array<{ questionId: string }>).map((q, i) => ({ ...q, questionId: `q${i + 1}` })) };

  const wide = normalizeGradingResult(call as never, exam, "openai", "test-model", { inputTokens: 0, outputTokens: 0 });
  const own = normalizeGradingResult(call as never, narrow(["q1", "q2"]) as never, "openai", "test-model", { inputTokens: 0, outputTokens: 0 });

  assert.equal(wide.questions.length, 6);
  assert.ok(wide.flags.length >= 4, "the whole-sheet view invents a missing-result flag per unasked question");
  assert.equal(own.questions.length, 2);
  assert.equal(own.flags.filter((flag) => flag.type === "rubric_mismatch").length, 0);
  assert.equal(own.questions.every((question) => question.transcript.length > 0), true);
});
