import assert from "node:assert/strict";
import test from "node:test";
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

test("per-request byte limits batch all pages in order instead of rejecting their combined size", () => {
  const plan = planGradingCalls({
    promptTokens: 100,
    fileTokens: [1200, 1200, 1200, 1200],
    fileBytes: [6, 4, 7, 3],
    maxBytesPerCall: 10,
    questions: questions(1),
    budget: budget({ maxCalls: 120, maxFilesPerCall: 5 }),
  });
  assert.equal(plan.oversize, false);
  assert.deepEqual(plan.groups.map((group) => group.files), [[0, 1], [2, 3]]);
  assert.deepEqual(plan.groups.flatMap((group) => group.files), [0, 1, 2, 3]);
  assert.match(plan.notes.join(" "), /بایت هر درخواست/);

  const oneTooLarge = planGradingCalls({
    promptTokens: 100,
    fileTokens: [1200],
    fileBytes: [11],
    maxBytesPerCall: 10,
    questions: questions(1),
    budget: budget({ maxCalls: 120, maxFilesPerCall: 5 }),
  });
  assert.equal(oneTooLarge.oversize, true);
  assert.deepEqual(oneTooLarge.groups, []);
  assert.match(oneTooLarge.notes.join(" "), /هیچ صفحه‌ای ارسال نشد/);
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

test("the 65,536-token global ceiling is lowered to the selected model and per-call limit", () => {
  assert.equal(callBudget({} as NodeJS.ProcessEnv, "gemini", "gemini-2.5-flash").outputTokens, 65_536);
  assert.equal(callBudget({} as NodeJS.ProcessEnv, "gemini", "gemini-1.5-flash").outputTokens, 8_192);
  assert.equal(callBudget({} as NodeJS.ProcessEnv, "openai", "gpt-4o-mini").outputTokens, 16_384);
  assert.equal(callBudget({} as NodeJS.ProcessEnv, "openai", "gpt-4.1").outputTokens, 32_768);
  assert.equal(callBudget({} as NodeJS.ProcessEnv, "openrouter", "openrouter/free").outputTokens, 8_192, "the free alias and its possible free-model fallbacks share a conservative cap");

  const configured = callBudget({
    NOMREH_MAX_OUTPUT_TOKENS: "64000",
    NOMREH_CALL_OUTPUT_TOKENS: "16000",
  } as unknown as NodeJS.ProcessEnv, "gemini", "gemini-2.5-flash");
  assert.equal(configured.outputTokens, 16_000, "the explicit per-call budget lowers both planning and the request");
  const cannotExceedGlobal = callBudget({
    NOMREH_MAX_OUTPUT_TOKENS: "64000",
    NOMREH_CALL_OUTPUT_TOKENS: "128000",
  } as unknown as NodeJS.ProcessEnv, "gemini", "gemini-2.5-flash");
  assert.equal(cannotExceedGlobal.outputTokens, 64_000, "a per-call override cannot exceed the 65,536 global setting");
});

test("PDF pages are not capped by count; planning follows only the real shared request budget", () => {
  const budget = callBudget({} as NodeJS.ProcessEnv, "kaya");
  assert.equal(budget.maxCalls, 120, "the call plan is aligned with the host's 120-request safety window");
  assert.equal(budget.maxFilesPerCall, 5);

  const pages = Array.from({ length: 600 }, () => 1200);
  const plan = planGradingCalls({
    promptTokens: 1500,
    fileTokens: pages,
    questions: [{ id: "q-1" }],
    budget,
  });
  assert.equal(plan.oversize, false, `all 600 pages fit the shared outbound call budget: ${plan.notes.join(" ")}`);
  assert.equal(plan.groups.length, 120);
  const covered = plan.groups.flatMap((group) => group.files).sort((a, b) => a - b);
  assert.deepEqual(covered, Array.from({ length: 600 }, (_, index) => index));

  const beyondWindow = planGradingCalls({
    promptTokens: 1500,
    fileTokens: Array.from({ length: 605 }, () => 1200),
    questions: [{ id: "q-1" }],
    budget,
  });
  assert.equal(beyondWindow.oversize, true, "a plan over 120 calls is refused for the actual shared egress limit, not a PDF page-count rule");
  assert.match(beyondWindow.notes.join(" "), /۱۲۰|120/);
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

test("the planner retains every page/question combination in a long multi-call job", () => {
  const plan = planGradingCalls({
    promptTokens: 2000,
    fileTokens: [1200, 1200, 1200, 1200],
    questions: questions(6),
    budget: budget({ inputTokens: 3000, outputTokens: 520, maxFilesPerCall: 1, maxCalls: 120 }),
  });
  assert.equal(plan.groups.length, 12);
  assert.deepEqual([...new Set(plan.groups.flatMap((group) => group.files))], [0, 1, 2, 3]);
  for (const fileIndex of [0, 1, 2, 3]) {
    const asked = plan.groups.filter((group) => group.files.includes(fileIndex)).flatMap((group) => group.questionIds);
    assert.deepEqual(asked, questions(6).map((question) => question.id), `all questions must be asked for every page group, including page group ${fileIndex}`);
  }
  assert.equal(plan.oversize, false);
});
