import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(__dirname, "..");
import { callBudget, estimateTextTokens, mergeGradingResults, planGradingCalls, vendorContextWindow, type CallBudget } from "../lib/server/context-budget";

/*
 * These tests exist because "any model must be able to do it" is a claim about arithmetic, and
 * arithmetic can be checked without a vendor: given a window and an output budget, the planner has
 * to produce a call count that actually fits, and the merge has to refuse anything ambiguous.
 */

const questions = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `q${index + 1}` }));

/** A budget with the defaults, overridden per test. */
const budget = (overrides: Partial<CallBudget>) => ({
  inputTokens: 0,
  outputTokens: 0,
  imageTokens: 1200,
  questionTokens: 260,
  maxCalls: 12,
  maxFilesPerCall: 0,
  intervalMs: 0,
  deadlineMs: 0,
  ...overrides,
});

test("no limits configured keeps the single call the product always made", () => {
  const plan = planGradingCalls({
    promptTokens: 4000,
    fileTokens: Array.from({ length: 7 }, () => 1200),
    questions: questions(6),
    budget: budget({ inputTokens: 0, outputTokens: 0 }),
  });
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.oversize, false);
  assert.deepEqual(plan.groups[0].questionIds, ["q1", "q2", "q3", "q4", "q5", "q6"]);
  assert.equal(plan.notes.length, 0);
});

test("a small context window splits the pages, not the questions", () => {
  /* A 8k window: prompt 3k, so four pages at 1.2k fit per call and the seventh starts a second. */
  const plan = planGradingCalls({
    promptTokens: 3000,
    fileTokens: Array.from({ length: 7 }, () => 1200),
    questions: questions(6),
    budget: budget({ inputTokens: 8000, outputTokens: 0 }),
  });
  assert.equal(plan.groups.length, 2);
  assert.deepEqual(plan.groups.map((group) => group.files.length), [4, 3]);
  /* Both halves still ask for every question: the split is over pages. */
  assert.equal(plan.groups[0].questionIds.length, 6);
  assert.equal(plan.groups[1].questionIds.length, 6);
  assert.match(plan.notes.join(" "), /دسته/);
});

test("a small output budget splits the questions, and each answer asks only for its own", () => {
  const plan = planGradingCalls({
    promptTokens: 2000,
    fileTokens: [1200, 1200],
    questions: questions(12),
    budget: budget({ inputTokens: 0, outputTokens: 1300 }),
  });
  assert.equal(plan.groups.length, 3);
  assert.deepEqual(plan.groups.map((group) => group.questionIds.length), [5, 5, 2]);
  assert.deepEqual(plan.groups.flatMap((group) => group.questionIds), questions(12).map((question) => question.id));
});

test("both limits together multiply, and the plan refuses before it runs past the cap", () => {
  const plan = planGradingCalls({
    promptTokens: 3000,
    fileTokens: Array.from({ length: 6 }, () => 1200),
    questions: questions(12),
    budget: budget({ inputTokens: 6000, outputTokens: 600, maxCalls: 2 }),
  });
  /* Prompt 3000 plus two pages at 1200 is 5400, under the 6000 window; a third page would be 6600,
   * so the pages fall into three groups of two. The answer budget allows two questions per call,
   * so twelve questions make six groups. Six times three is eighteen calls — more than two. */
  assert.deepEqual(plan.groups.slice(0, 2).map((group) => group.files), [[0, 1], [0, 1]]);
  assert.equal(plan.groups.length, 18);
  assert.equal(plan.oversize, true);
  assert.match(plan.notes.join(" "), /NOMREH_MAX_CALLS/);
  /* The point of the cap: it refuses with the count, instead of quietly buying eighteen calls. */
  assert.match(plan.notes.join(" "), /۱۸|18/);
});

test("a page bigger than the whole window is still sent, alone, with a note", () => {
  const plan = planGradingCalls({
    promptTokens: 500,
    fileTokens: [20000, 1000],
    questions: questions(1),
    budget: budget({ inputTokens: 4000, outputTokens: 0 }),
  });
  assert.deepEqual(plan.groups.map((group) => group.files), [[0], [1]]);
  assert.match(plan.notes.join(" "), /به‌تنهایی/);
});

const graded = (questionId: string, score: number, transcript: string, confidence = 0.9) => ({
  questionId,
  transcript,
  score,
  maxScore: 2,
  confidence,
});

test("a page split's blank answer never overrides the call that actually saw the page", () => {
  /* Same question, two calls: the first never saw its page and returns an empty transcript. */
  const merged = mergeGradingResults([
    { totalScore: 0, maxScore: 2, questions: [graded("q1", 0, "")], flags: [] },
    { totalScore: 1, maxScore: 2, questions: [graded("q1", 1, "پاسخ خوانده شد")], flags: [] },
  ]);
  assert.equal(merged.questions.length, 1);
  assert.equal(merged.questions[0].score, 1);
  assert.equal(merged.totalScore, 1);
});

test("two real answers to the same question: the more confident one wins", () => {
  const merged = mergeGradingResults([
    { totalScore: 0, maxScore: 2, questions: [graded("q1", 0, "خوانش الف", 0.55)], flags: [] },
    { totalScore: 2, maxScore: 2, questions: [graded("q1", 2, "خوانش ب", 0.93)], flags: [] },
  ]);
  assert.equal(merged.questions[0].score, 2);
});

test("an equally confident disagreement is reported, never silently resolved", () => {
  const disagreements: Array<[string, number, number]> = [];
  const merged = mergeGradingResults(
    [
      { totalScore: 2, maxScore: 2, questions: [graded("q1", 2, "پاسخ", 0.9)], flags: [] },
      { totalScore: 1, maxScore: 2, questions: [graded("q1", 1, "پاسخ", 0.9)], flags: [] },
    ],
    (questionId, kept, dropped) => disagreements.push([questionId, kept, dropped]),
  );
  assert.equal(merged.questions.length, 1);
  assert.deepEqual(disagreements, [["q1", 2, 1]]);
});

test("a question split adds up and keeps both flag lists", () => {
  const merged = mergeGradingResults([
    { totalScore: 2, maxScore: 2, questions: [graded("q1", 2, "الف")], flags: [{ type: "ambiguous" }] },
    { totalScore: 1, maxScore: 3, questions: [graded("q2", 1, "ب")], flags: [{ type: "other" }] },
  ]);
  assert.equal(merged.questions.length, 2);
  assert.equal(merged.totalScore, 3);
  assert.equal(merged.flags.length, 2);
});

test("the budget reads its numbers from the environment and clamps them", () => {
  const budget = callBudget({
    NOMREH_CALL_INPUT_TOKENS: "9000",
    NOMREH_CALL_OUTPUT_TOKENS: "2048",
    NOMREH_IMAGE_TOKENS: "900",
    NOMREH_QUESTION_TOKENS: "200",
    NOMREH_MAX_CALLS: "4",
  } as unknown as NodeJS.ProcessEnv);
  assert.deepEqual(
    { inputTokens: budget.inputTokens, outputTokens: budget.outputTokens, imageTokens: budget.imageTokens, questionTokens: budget.questionTokens, maxCalls: budget.maxCalls },
    { inputTokens: 9000, outputTokens: 2048, imageTokens: 900, questionTokens: 200, maxCalls: 4 },
  );
  /* A wild value is clamped, not trusted: a window of a hundred million tokens would plan one call
   * for a booklet no model can hold. */
  const clamped = callBudget({ NOMREH_CALL_INPUT_TOKENS: "999999999" } as unknown as NodeJS.ProcessEnv);
  assert.equal(clamped.inputTokens, 4_000_000);
});

test("a long scanned sheet is planned, not refused", () => {
  /*
   * The page ceiling and the call cap have to agree, or raising one only changes which refusal the
   * teacher reads. A 40-page scan at 5 images per call is 8 page groups; with a single question group
   * that is 8 calls, and the old default cap of 12 would have allowed it — but the old *page* limit
   * (20) refused the file before planning ever ran. Now the page limit is 50 and the cap is 40, so a
   * booklet this size is planned and graded. The numbers here are the defaults, not overrides.
   */
  const budget = callBudget({} as NodeJS.ProcessEnv, "kaya");
  assert.equal(budget.maxCalls, 40);
  assert.equal(budget.maxFilesPerCall, 5);

  const pages = Array.from({ length: 40 }, () => 1200);
  const plan = planGradingCalls({
    promptTokens: 1500,
    fileTokens: pages,
    questions: Array.from({ length: 8 }, (_, index) => ({ id: `q-${index}` })),
    budget,
  });
  assert.equal(plan.oversize, false, `a 40-page sheet must be planned: ${plan.notes.join(" ")}`);
  assert.equal(plan.groups.length, 8, "40 pages at 5 per call is 8 calls");
  /* Every page is in exactly one group: nothing is dropped between planning and sending. */
  const covered = plan.groups.flatMap((group) => group.files).sort((a, b) => a - b);
  assert.deepEqual(covered, Array.from({ length: 40 }, (_, index) => index));
});

test("the page limits are settings, and their defaults are stated", async () => {
  /*
   * `MAX_PDF_PAGES` used to be a constant 20 that no operator could change without editing code —
   * and it was read once at import, so even an environment variable would have needed a restart.
   * Both numbers are settings now, because the right value depends on the host's egress allowance,
   * which only the operator knows.
   *
   * This is checked by behaviour, not by grepping the source: a test that matches a string passes
   * when the code is renamed and fails when it is merely reformatted, which is exactly backwards.
   */
  const vision = await import("../lib/server/pdf-vision");
  const saved = { pages: process.env.NOMREH_MAX_PDF_PAGES, files: process.env.NOMREH_MAX_VISION_FILES };
  try {
    delete process.env.NOMREH_MAX_PDF_PAGES;
    delete process.env.NOMREH_MAX_VISION_FILES;
    assert.equal(vision.maxPdfPages(), 50, "the default must cover a full booklet, not 20 pages");
    assert.equal(vision.maxVisionFiles(), 60);

    process.env.NOMREH_MAX_PDF_PAGES = "80";
    assert.equal(vision.maxPdfPages(), 80, "a setting must take effect without a restart");

    process.env.NOMREH_MAX_PDF_PAGES = "0";
    assert.equal(vision.maxPdfPages(), 50, "zero is a typo, not a request to refuse every file");
    process.env.NOMREH_MAX_PDF_PAGES = "garbage";
    assert.equal(vision.maxPdfPages(), 50);
    process.env.NOMREH_MAX_PDF_PAGES = "100000";
    assert.equal(vision.maxPdfPages(), 200, "the ceiling still protects memory");
  } finally {
    if (saved.pages === undefined) delete process.env.NOMREH_MAX_PDF_PAGES;
    else process.env.NOMREH_MAX_PDF_PAGES = saved.pages;
    if (saved.files === undefined) delete process.env.NOMREH_MAX_VISION_FILES;
    else process.env.NOMREH_MAX_VISION_FILES = saved.files;
  }
});

test("the token estimate leans high, which is the safe direction", () => {
  /* Persian costs more tokens per character than English; 2.2 chars per token over-states. */
  assert.equal(estimateTextTokens("a".repeat(2200)), 1000);
  assert.ok(estimateTextTokens("سلام دنیا") >= 4);
});

test("with nothing configured the window comes from the vendor, not from zero", () => {
  /* The default path used to be "one call for everything", which is the one shape a small model
   * cannot serve. The default now asks what the vendor can hold, and an unknown vendor is assumed
   * small rather than unbounded. */
  assert.equal(callBudget({} as unknown as NodeJS.ProcessEnv, "gemini").inputTokens, 1_000_000);
  assert.equal(callBudget({} as unknown as NodeJS.ProcessEnv, "kaya").inputTokens, 32_000);
  assert.ok(vendorContextWindow("tokenrouter") <= 32_000);
  assert.ok(vendorContextWindow("something-unknown") <= 16_000);
});

test("a provider that accepts few images per request splits the pages even with a huge window", () => {
  /* The 400 that looks like a broken model: four pages fit the window easily, the gateway accepts
   * two images per request. */
  const plan = planGradingCalls({
    promptTokens: 2000,
    fileTokens: [1200, 1200, 1200, 1200, 1200],
    questions: questions(2),
    budget: budget({ inputTokens: 100000, maxFilesPerCall: 2 }),
  });
  assert.deepEqual(plan.groups.map((group) => group.files.length), [2, 2, 1]);
  assert.match(plan.notes.join(" "), /حداکثر 2 تصویر/);
});

test("a deadline keeps the calls that fit and names the questions left unanswered", () => {
  /* Six questions at two per call is three calls; at 100 s each that is five minutes, and the
   * operator allowed four. The result must say which questions it never reached instead of
   * returning a score that silently omits them. */
  const plan = planGradingCalls({
    promptTokens: 2000,
    fileTokens: [1200, 1200],
    questions: questions(6),
    budget: budget({ outputTokens: 520, deadlineMs: 240_000 }),
    callSeconds: 100,
  });
  assert.equal(plan.groups.length, 2);
  assert.deepEqual(plan.uncovered, ["q5", "q6"]);
  assert.equal(plan.oversize, false);
  assert.match(plan.notes.join(" "), /بی‌نتیجه/);
});

test("the deadline never trims the plan to nothing", () => {
  /* A run too slow for its own deadline still makes one call: a result about part of the sheet is
   * worth more than a timeout, as long as the rest is reported. */
  const plan = planGradingCalls({
    promptTokens: 2000,
    fileTokens: [1200, 1200],
    questions: questions(8),
    budget: budget({ outputTokens: 520, deadlineMs: 30_000 }),
    callSeconds: 100,
  });
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.uncovered.length, 6);
});
