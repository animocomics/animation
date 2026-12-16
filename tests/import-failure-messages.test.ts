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
  const applyJobResult = importer.indexOf("onChange({ questions: finished.questions", poll);
  assert.ok(saveBeforeRead >= 0 && saveBeforeRead < post, "persist the exam before submitting its import");
  assert.ok(post < acceptedJob && acceptedJob < poll && poll < applyJobResult, "a 202 start response must be polled and its finished questions applied");
});

test("question and key imports get a pollable job before PDF text extraction and rasterisation", () => {
  const jobStart = importRoute.indexOf("const started = startImportJob(jobKey)");
  const background = importRoute.indexOf("void (async () => {", jobStart);
  const preparation = importRoute.indexOf("await prepareImportSources(", background);
  const response = importRoute.indexOf('return NextResponse.json({ jobId: started.job.id, status: "working"', background);
  assert.ok(jobStart >= 0 && jobStart < background, "the job must exist before background work starts");
  assert.ok(background < preparation, "PDF parsing and image preparation must happen in the job, not the POST");
  assert.ok(preparation < response, "the start response must hand back the job that owns PDF preparation");
  assert.match(importRoute, /input\.mode === "answer-key-only"/, "separate answer-key reads must use the same job path");
  assert.match(importRoute, /mergeAnswerKeyProviderResponses\(/, "key-only batch results must be merged before they are applied to existing questions");
  assert.match(importRoute, /runProviderFileBatches\(/, "the provider call must be split by its per-request file limit");
});

test("combined sources run a dedicated key read after question extraction, with source-number linking and a full-job call preflight", () => {
  const questionCall = importRoute.indexOf('task: "question-import"');
  const answerKeyCall = importRoute.indexOf('task: "answer-key-import"', questionCall);
  const preflight = importRoute.indexOf("if (plannedCalls > totalCallBudget)");
  const questionPlan = importRoute.indexOf("const questionPlan = planProviderFileBatchRun");
  assert.ok(questionPlan >= 0 && preflight > questionPlan && preflight < questionCall, "both phases must fit the safety window before any paid call begins");
  assert.ok(questionCall >= 0 && answerKeyCall > questionCall, "the key task must run after questions exist");
  assert.match(importRoute, /selectAnswerKeySources\(/, "question-only files must not be sent to the dedicated key reader");
  assert.match(importRoute, /sourceQuestionNumbers: draft\.sourceQuestionNumbers/, "renumbered draft rows must link using the printed question number");
  assert.match(importRoute, /allowPartial: true/, "a partly readable key must remain a reviewable draft, not discard the readable questions");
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
