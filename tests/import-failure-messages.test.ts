import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * "پیش‌نویس ساخته نشد / خواندن سؤال و کلید کامل نشد" was a dead end.
 *
 * That sentence only ever appeared when the server's reply was not JSON — which in
 * practice means a reverse proxy answered instead of the app (a 504 for a request
 * that ran too long, or an HTML error page). The panel read it as an empty object and
 * produced the generic line, so the teacher had no idea whether to change the file,
 * the key, the model or the host. These assertions keep the two real cases named.
 */
const importer = readFileSync(new URL("../components/grading/question-source-importer.tsx", import.meta.url), "utf8");
const importRoute = readFileSync(new URL("../app/api/grading/import/route.ts", import.meta.url), "utf8");

test("the UI's submit path saves first, then starts and polls a question-import job", () => {
  const saveBeforeRead = importer.indexOf("await beforeRead?.();");
  const post = importer.indexOf('fetch("/api/grading/import"', saveBeforeRead);
  const acceptedJob = importer.indexOf("if (response.status === 202)", post);
  const poll = importer.indexOf("pollImportJob(started.jobId", acceptedJob);
  const applyJobResult = importer.indexOf("questions: finished.questions", poll);
  assert.ok(saveBeforeRead >= 0 && saveBeforeRead < post, "persist the exam before submitting its import");
  assert.ok(post < acceptedJob && acceptedJob < poll && poll < applyJobResult, "a 202 start response must be polled and its finished questions applied");
});

test("question and key imports get a pollable job before PDF text extraction and rasterisation", () => {
  const jobStart = importRoute.indexOf('const started = startImportJob(jobKey, Date.now(), "import", { ownerId: user.id })');
  const background = importRoute.indexOf("void (async () => {", jobStart);
  const preparation = importRoute.indexOf("await prepareImportSources(", background);
  const response = importRoute.indexOf('return NextResponse.json({ jobId: started.job.id, status: "working"', background);
  assert.ok(jobStart >= 0 && jobStart < background, "the job must exist before background work starts");
  assert.ok(background < preparation, "PDF parsing and image preparation must happen in the job, not the POST");
  assert.ok(preparation < response, "the start response must hand back the job that owns PDF preparation");
  assert.match(importRoute, /input\.mode === "answer-key-only"/, "separate answer-key reads must use the same job path");
  assert.match(importRoute, /mergeAnswerKeyProviderResponses\(/, "key-only batch results must be merged before application or detached storage");
  assert.match(importRoute, /hasCompleteQuestionMap/, "existing questions are an optional mapping aid, not an import prerequisite");
  assert.match(importRoute, /answerKeyMapIdentity/, "a later key read can run again after questions are added because its mapping context changed");
  assert.match(importRoute, /answerKeyDraft,/, "a key read without a complete question map must be retained as a separate draft");
  assert.doesNotMatch(importRoute, /ابتدا صورت سؤال‌ها و گزینه‌های تستی را وارد/, "do not reject the key file because question rows are absent");
  assert.match(importer, /finished\.answerKeyDraft/, "the UI must persist and show a key-only result with no questions");
  assert.match(importRoute, /runProviderFileBatches\(/, "the provider call must be split by its per-request file limit");
});

test("combined PDF imports read full pages once for questions, answers and marks, with a preflight before the provider call", () => {
  const questionCall = importRoute.indexOf('task: "question-import"');
  const preflight = importRoute.indexOf("if (questionPlan.batches.length > totalCallBudget)");
  const questionPlan = importRoute.indexOf("const questionPlan = planProviderFileBatchRun");
  assert.ok(questionPlan >= 0 && preflight > questionPlan && preflight < questionCall, "the complete one-pass plan must fit the safety window before any paid call begins");
  assert.match(importRoute, /const fullPageRead = input\.mode === "questions-and-key"/, "combined imports must keep each original PDF page intact");
  assert.match(importRoute, /maxPartsPerSource = fullPageRead \? 1/);
  assert.match(importRoute, /linePartsPerSource = fullPageRead \? 1/);
  assert.doesNotMatch(importRoute, /selectAnswerKeySources\(/, "combined sources must not send the whole PDF through a second key-only pass");
  assert.equal((importRoute.match(/task: "answer-key-import"/g) ?? []).length, 1, "the separate key path remains only for answer-key-only imports");
  assert.match(importRoute, /task: "question-import"/, "the one question-import schema already carries answers, maxScore and rubric");
});

test("Gemma's scanned-PDF rubric audit is opt-in to that path and does not replace the first read on failure", () => {
  assert.match(importRoute, /enabled: config\.provider === "openrouter"\s*&&\s*\/gemma\/i\.test\(config\.model\)\s*&&\s*files\.length === 1\s*&&\s*files\[0\]\.type === "application\/pdf"/);
  assert.match(importRoute, /\(!textPlan \|\| textPlan\.scanned \|\| textPlan\.formulaPages\.length > 0\)/, "the focused reread includes scans and mixed PDFs with formula-heavy score pages, not prose-only PDFs");
  assert.match(importRoute, /every planning\/model failure leaves the successful first import untouched/);
  assert.match(importRoute, /if \(!responses\.length\) return \{ \.\.\.empty, warnings: failureWarning \};/);
  assert.match(importRoute, /callsAlreadyUsed: providerCallsStarted/);
});

test("the live provider smoke runs only by explicit manual dispatch, never on every code push", () => {
  const workflow = readFileSync(new URL("../.github/workflows/gapgpt-gemini-flash-import-smoke.yml", import.meta.url), "utf8");
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s*push:/m, "pushing code must not spend provider tokens automatically");
});

test("the live smoke checks the model-reported document count, not a hard-coded question total", () => {
  const smoke = readFileSync(new URL("../scripts/gapgpt-gemini-flash-import-smoke.cjs", import.meta.url), "utf8");
  assert.doesNotMatch(smoke, /EXPECTED_QUESTION_COUNT|exactly 20/i);
  assert.match(smoke, /report\.expectedQuestionCount/);
  assert.match(smoke, /report\.questionCount !== report\.expectedQuestionCount/);
});

test("a scan's missing text layer is logged as an expected local-raster fallback, not an error", () => {
  assert.match(importRoute, /pdf scan detected:/);
  assert.match(importRoute, /local rasterization and vision path selected/);
  assert.doesNotMatch(importRoute, /pdf text layer: none/);
});

test("a non-JSON gateway failure is named, not swallowed", () => {
  assert.match(importer, /response\.text\(\)/, "the body must be read as text, not assumed to be JSON");
  assert.match(importer, /پروکسی هاست/, "the proxy case must be named");
  assert.match(importer, /گزارش هیچ|HTTP \$\{response\.status\}/, "the real status must reach the operator");
  assert.doesNotMatch(importer, /response\.json\(\)\.catch\(\(\) => \(\{\}\)\)/, "an unparseable body must not become an empty object");
});

test("grading batches by per-request provider bytes instead of rejecting a PDF by its combined size", () => {
  const grading = readFileSync(new URL("../app/api/grade/route.ts", import.meta.url), "utf8");
  assert.match(grading, /fileBytes: preparedFileBytes/);
  assert.match(grading, /maxBytesPerCall: providerByteLimit/);
  assert.doesNotMatch(grading, /preparedBytes\s*>\s*providerByteLimit/, "the total across all pages is not a single request body");
  assert.doesNotMatch(grading, /approximateFileBytes\s*>\s*providerByteLimit\s*&&\s*!hasPdf/, "multiple page images may be split into ordered requests");
});

test("provider calls default to ten minutes and failures remain explicit", () => {
  const providers = readFileSync(new URL("../lib/server/providers.ts", import.meta.url), "utf8");
  const diagnostics = readFileSync(new URL("../app/api/diagnostics/route.ts", import.meta.url), "utf8");
  const grading = readFileSync(new URL("../app/api/grade/route.ts", import.meta.url), "utf8");
  const importerRoute = readFileSync(new URL("../app/api/grading/import/route.ts", import.meta.url), "utf8");
  assert.match(providers, /function providerTimeoutMs\(\)/);
  assert.match(providers, /NOMREH_PROVIDER_TIMEOUT_MS/);
  assert.match(providers, /return 600_000;/, "the default provider deadline must be ten minutes");
  assert.match(providers, /مهلت \$\{minutes\} دقیقه‌ای/);
  assert.match(diagnostics, /: 600_000/);
  assert.match(grading, /maxDuration = 600/);
  assert.match(importerRoute, /maxDuration = 600/);
});
