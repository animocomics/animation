import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { gradingWorkKey } from "../lib/server/grading-work-key";
import type { GradeApiRequest } from "../lib/types";

function request(overrides: Partial<GradeApiRequest> = {}): GradeApiRequest {
  return {
    examId: "exam-1",
    submissionId: "submission-1",
    exam: {
      title: "آزمون",
      subject: "ریاضی",
      passScore: 10,
      settings: {
        gradingMode: "balanced",
        reviewThreshold: 0.7,
        anonymize: false,
        requireApproval: true,
        instructions: "پاسخ جایگزین را بپذیر.",
      },
      questions: [{
        id: "q1",
        number: 1,
        type: "short_answer",
        prompt: "دو به‌علاوهٔ دو؟",
        maxScore: 2,
        answer: "۴",
        options: [],
        acceptedAnswers: [],
        partialCredit: true,
        errorCarriedForward: false,
        rubric: [],
      }],
    },
    student: { name: "دانش‌آموز", code: "A-1" },
    files: [{ name: "page.jpg", type: "image/jpeg", data: "aW1hZ2UtYnl0ZXM=" }],
    ...overrides,
  } as GradeApiRequest;
}

const config = { provider: "openai" as const, model: "vision-model", apiKey: "secret-key-one" };
const attemptId = "attempt_12345678";

test("identical grading requests within one attempt have a stable private content key", () => {
  const first = gradingWorkKey("teacher-a", request(), config, attemptId);
  const second = gradingWorkKey("teacher-a", request(), config, attemptId);
  assert.equal(first, second);
  assert.match(first, /^grade:teacher-a:[a-f0-9]{64}$/);
  assert.doesNotMatch(first, /secret-key-one|aW1hZ2UtYnl0ZXM=/);
});

test("grading cache identity changes with owner, attempt, payload, rubric, or provider credentials", () => {
  const original = gradingWorkKey("teacher-a", request(), config, attemptId);
  assert.notEqual(gradingWorkKey("teacher-b", request(), config, attemptId), original);
  assert.notEqual(gradingWorkKey("teacher-a", request(), config, "attempt_87654321"), original, "a deliberate new attempt must not inherit the old result");
  assert.notEqual(gradingWorkKey("teacher-a", request({ files: [{ name: "page.jpg", type: "image/jpeg", data: "cGFnZS0y" }] }), config, attemptId), original);
  assert.notEqual(gradingWorkKey("teacher-a", request({ exam: { ...request().exam, passScore: 9 } }), config, attemptId), original);
  assert.notEqual(gradingWorkKey("teacher-a", request(), { ...config, apiKey: "secret-key-two" }, attemptId), original);
  assert.notEqual(gradingWorkKey("teacher-a", request(), { ...config, model: "other-model" }, attemptId), original);
});

test("the grading UI preserves an unresolved attempt key and clears it after applying a result", () => {
  const wizard = readFileSync("components/grading/grading-wizard.tsx", "utf8");
  const route = readFileSync("app/api/grade/route.ts", "utf8");
  assert.match(wizard, /gradeAttemptIds\.current\.get\(submission\.id\)/);
  assert.match(wizard, /\"Idempotency-Key\": idempotencyKey/);
  assert.match(wizard, /gradeAttemptIds\.current\.delete\(submission\.id\)/);
  assert.match(wizard, /started\.status === "done" && started\.result/);
  assert.match(route, /result: startedGrade\.job\.result\?\.result/);
});
