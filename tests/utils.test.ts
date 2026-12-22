import assert from "node:assert/strict";
import test from "node:test";
import type { Question } from "../lib/types";
import { examClassLabel, faNumber, rubricScore, totalExamScore } from "../lib/utils";

const quarterPointQuestion: Question = {
  id: "question_decimal",
  number: 1,
  type: "short_answer",
  prompt: "",
  maxScore: 0.75,
  answer: "",
  options: [],
  acceptedAnswers: [],
  partialCredit: true,
  errorCarriedForward: false,
  rubric: [0.25, 0.25, 0.25].map((points, index) => ({
    id: `rubric_${index + 1}`,
    label: `Criterion ${index + 1}`,
    description: "",
    points,
  })),
};

test("an unclassed exam is labeled explicitly in the UI without storing a fake class", () => {
  assert.equal(examClassLabel(""), "بدون کلاس");
  assert.equal(examClassLabel("   "), "بدون کلاس");
  assert.equal(examClassLabel(" یازدهم الف "), "یازدهم الف");
});

test("rubric and exam totals preserve hundredths instead of rounding 0.75 to 0.8", () => {
  assert.equal(rubricScore(quarterPointQuestion), 0.75);
  assert.equal(totalExamScore({ questions: [quarterPointQuestion] }), 0.75);
  assert.ok(faNumber(0.75).includes("۷۵"), "score labels show both decimal digits");
  assert.notEqual(faNumber(0.75), faNumber(0.8), "0.75 and 0.8 must not look identical in the UI");
});
