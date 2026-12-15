#!/usr/bin/env node
"use strict";

/*
 * A one-run, real-app acceptance test for the exact question-and-answer-key upload path.
 * The API key is supplied only through GAPGPT_API_KEY, saved through Nomreh's admin API,
 * and is never printed. The document is supplied as --pdf and is uploaded by the browser
 * through the same combined-file control a teacher uses.
 */
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtempSync, appendFileSync, rmSync, statSync, readFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const BASE_URL = (process.env.NOMREH_LIVE_BASE_URL || "http://127.0.0.1:3187").replace(/\/+$/, "");
const PROVIDER = "gapgpt";
const MODEL = "gemini-2.5-flash";
const PDF_NAME = "امتحان نهایی فیزیک 3 دوازدهم تجربی دی 97 + پاسخ.pdf";
const API_KEY = process.env.GAPGPT_API_KEY || "";
const ADMIN_USERNAME = process.env.NOMREH_ADMIN_USERNAME || "live-admin";
const ADMIN_PASSWORD = process.env.NOMREH_ADMIN_PASSWORD || "LiveTestAdmin123";
const TEACHER_USERNAME = process.env.NOMREH_TEACHER_USERNAME || "live-teacher";
const TEACHER_PASSWORD = process.env.NOMREH_TEACHER_PASSWORD || "LiveTestTeacher123";
const START_TIMEOUT_MS = 240_000;
const JOB_TIMEOUT_MS = 12 * 60_000;

function redact(value) {
  let text = String(value ?? "");
  if (API_KEY) text = text.split(API_KEY).join("[API KEY REDACTED]");
  return text
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "[API KEY REDACTED]")
    .replace(/AIza[A-Za-z0-9_-]{10,}/g, "[API KEY REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, "Bearer [API KEY REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 600);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePdfArgument() {
  const index = process.argv.indexOf("--pdf");
  if (index < 0 || !process.argv[index + 1]) throw new Error("Pass the main-branch PDF using --pdf <path>.");
  const file = path.resolve(process.argv[index + 1]);
  const stat = statSync(file);
  if (!stat.isFile() || stat.size < 10) throw new Error("The supplied PDF is missing or empty.");
  if (!file.toLowerCase().endsWith(".pdf")) throw new Error("The supplied input is not a PDF.");
  return file;
}

async function responseJson(response, label) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload && typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    throw new Error(`${label}: ${redact(detail)}`);
  }
  return payload;
}

function appendSummary(report) {
  const lines = [
    "## Live app test — GapGPT / Gemini 2.5 Flash",
    "",
    `- Provider/model: \`${PROVIDER}\` / \`${MODEL}\``,
    `- Secret available to the runner: **${report.secretPresent ? "yes (value hidden)" : "no"}**`,
    `- PDF: \`${PDF_NAME}\` from \`origin/main\``,
    ...(report.pdfSha256 ? [`- PDF SHA-256: \`${report.pdfSha256}\``] : []),
    "- App path: step 2 → “سؤال و کلید در یک فایل” → combined source → “ساخت پیش‌نویس سؤال و کلید”",
    `- Result: **${report.status || "not run"}**`,
  ];
  if (report.httpStatus) lines.push(`- Import start response: HTTP ${report.httpStatus}`);
  if (report.questionCount !== undefined) lines.push(`- Draft questions returned: ${report.questionCount}`);
  if (report.warningCount !== undefined) lines.push(`- Import warnings: ${report.warningCount}`);
  if (report.elapsedSeconds !== undefined) lines.push(`- Elapsed: ${report.elapsedSeconds}s`);
  if (report.teacherError) lines.push(`- Teacher-safe result: ${redact(report.teacherError)}`);
  if (report.diagnostic) lines.push(`- Redacted administrator diagnostic: ${redact(report.diagnostic)}`);
  if (report.reason) lines.push(`- Test detail: ${redact(report.reason)}`);
  const text = `${lines.join("\n")}\n`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

async function waitForServer(server) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`The local app exited during startup (exit ${server.exitCode}).`);
    try {
      const response = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(4_000) });
      if (response.ok) return;
    } catch {
      // Next.js is still compiling or has not bound the port yet.
    }
    await sleep(1_000);
  }
  throw new Error("The local app did not become ready within four minutes.");
}

async function stopServer(server) {
  if (!server || server.exitCode !== null) return;
  server.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (server.exitCode === null) server.kill("SIGKILL");
      resolve();
    }, 8_000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function makeExam(examId) {
  const now = new Date().toISOString();
  return {
    id: examId,
    title: "آزمون زندهٔ ورودی فیزیک — فقط پیش‌نویس",
    code: `LIVE-${Date.now()}`,
    subject: "فیزیک",
    classId: "",
    className: "آزمون موقت",
    date: now,
    passScore: 10,
    duration: 90,
    status: "draft",
    questions: [{
      id: `question-${examId}`,
      number: 1,
      type: "short_answer",
      prompt: "",
      maxScore: 1,
      answer: "",
      options: [],
      acceptedAnswers: [],
      partialCredit: false,
      errorCarriedForward: false,
      rubric: [],
    }],
    questionSources: [],
    questionsNeedReview: false,
    questionsImported: false,
    questionImportWarnings: [],
    settings: {
      gradingMode: "balanced",
      reviewThreshold: 0.7,
      anonymize: true,
      requireApproval: true,
      instructions: "این فقط آزمون زندهٔ خواندن سؤال و کلید است؛ نمره‌ای تصحیح یا نهایی نمی‌شود.",
    },
    submissions: [],
    createdAt: now,
    updatedAt: now,
    isDemo: false,
  };
}

async function main() {
  const report = { secretPresent: Boolean(API_KEY), status: "not run" };
  let browser;
  let server;
  let adminContext;
  let teacherContext;
  let dataDir;

  try {
    if (!API_KEY) {
      report.status = "blocked — missing secret";
      throw new Error("The GitHub Actions secret Gapgpt_api_key was not provided as GAPGPT_API_KEY; no provider request was made.");
    }
    if (API_KEY.length < 12) throw new Error("The configured API key is shorter than the app's minimum accepted length; no provider request was made.");
    const pdfPath = parsePdfArgument();
    report.pdfSha256 = createHash("sha256").update(readFileSync(pdfPath)).digest("hex");
    dataDir = mkdtempSync(path.join(os.tmpdir(), "nomreh-gapgpt-live-"));

    const appEnv = { ...process.env };
    // The web process only needs the encrypted key saved through /api/provider; do not
    // inherit the Actions secret into its environment or child process.
    delete appEnv.GAPGPT_API_KEY;
    Object.assign(appEnv, {
      NODE_ENV: "development",
      NOMREH_DATA_DIR: dataDir,
      NOMREH_ADMIN_USERNAME: ADMIN_USERNAME,
      NOMREH_ADMIN_PASSWORD: ADMIN_PASSWORD,
      NOMREH_TEACHER_USERNAME: TEACHER_USERNAME,
      NOMREH_TEACHER_PASSWORD: TEACHER_PASSWORD,
      NOMREH_OUTBOUND_WINDOW_LIMIT: "100000",
      PORT: new URL(BASE_URL).port || "3187",
    });
    server = spawn(process.execPath, [path.join(ROOT, "node_modules/next/dist/bin/next"), "dev", "-H", "0.0.0.0", "-p", appEnv.PORT], {
      cwd: ROOT,
      env: appEnv,
      stdio: "ignore",
    });
    // Do not stream or print server output: the redacted job poll is the diagnostic source.
    await waitForServer(server);

    browser = await chromium.launch({ headless: true });
    adminContext = await browser.newContext();
    teacherContext = await browser.newContext();

    const adminLogin = await adminContext.request.post(`${BASE_URL}/api/auth/login`, {
      data: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
      timeout: 30_000,
    });
    const adminUser = await responseJson(adminLogin, "Administrator login");
    assert.equal(adminUser.user?.role, "admin", "the seeded administrator account must authenticate as admin");

    const saveProvider = await adminContext.request.post(`${BASE_URL}/api/provider`, {
      data: { provider: PROVIDER, model: MODEL, apiKey: API_KEY },
      timeout: 30_000,
    });
    const providerPayload = await responseJson(saveProvider, "Saving the selected provider/model in Nomreh");
    assert.equal(providerPayload.status?.provider, PROVIDER, "Nomreh must store GapGPT as the provider");
    assert.equal(providerPayload.status?.model, MODEL, "Nomreh must store the exact Gemini 2.5 Flash model");
    assert.equal(providerPayload.status?.configured, true, "Nomreh must be able to decrypt the saved API key");

    const teacherLogin = await teacherContext.request.post(`${BASE_URL}/api/auth/login`, {
      data: { username: TEACHER_USERNAME, password: TEACHER_PASSWORD },
      timeout: 30_000,
    });
    const teacherUser = await responseJson(teacherLogin, "Teacher login");
    assert.equal(teacherUser.user?.role, "teacher", "the upload must run as a teacher, like the real workspace flow");

    const statusResponse = await teacherContext.request.get(`${BASE_URL}/api/provider`, { timeout: 30_000 });
    const statusPayload = await responseJson(statusResponse, "Reading the configured provider in the teacher app");
    assert.equal(statusPayload.status?.provider, PROVIDER);
    assert.equal(statusPayload.status?.model, MODEL);
    assert.equal(statusPayload.status?.configured, true);

    const workspaceResponse = await teacherContext.request.get(`${BASE_URL}/api/workspace`, { timeout: 30_000 });
    const workspace = await responseJson(workspaceResponse, "Loading the isolated test workspace");
    const examId = `live-gapgpt-${Date.now()}`;
    const exam = makeExam(examId);
    const data = workspace.data || {
      exams: [],
      classes: [],
      settings: {
        provider: PROVIDER,
        model: MODEL,
        gradingMode: "balanced",
        reviewThreshold: 0.7,
        anonymize: true,
        requireApproval: true,
      },
    };
    const nextData = {
      ...data,
      exams: [...(data.exams || []).filter((item) => item.id !== examId), exam],
      classes: data.classes || [],
      settings: { ...data.settings, provider: PROVIDER, model: MODEL },
    };
    const saveWorkspace = await teacherContext.request.post(`${BASE_URL}/api/workspace`, {
      data: { data: nextData, expectedRevision: workspace.revision || 0 },
      timeout: 30_000,
    });
    await responseJson(saveWorkspace, "Saving the temporary exam to the teacher workspace");

    const page = await teacherContext.newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(`${BASE_URL}/grading?exam=${encodeURIComponent(examId)}&step=2`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.locator(".question-source-importer").waitFor({ state: "visible", timeout: 120_000 });
    await page.locator(".connection-pill.connected").waitFor({ state: "visible", timeout: 60_000 });

    // Use the actual combined upload control; do not call the import API directly.
    const combinedUpload = page.getByRole("button", { name: "سؤال و کلید در یک فایل", exact: true });
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 30_000 }),
      combinedUpload.click(),
    ]);
    await chooser.setFiles(pdfPath);
    await page.locator(".question-source-file").first().waitFor({ state: "visible", timeout: 60_000 });
    const fileName = await page.locator(".question-source-file-name strong").first().innerText();
    assert.match(fileName, /امتحان نهایی فیزیک 3 دوازدهم تجربی دی 97 \+ پاسخ\.pdf/);
    const selectedKind = await page.locator(".question-source-role select").first().inputValue();
    assert.equal(selectedKind, "combined", "the file must be marked سؤال و کلید با هم");

    const importButton = page.getByRole("button", { name: "ساخت پیش‌نویس سؤال و کلید", exact: true });
    const [importResponse] = await Promise.all([
      page.waitForResponse((response) => {
        const request = response.request();
        return new URL(response.url()).pathname === "/api/grading/import" && request.method() === "POST";
      }, { timeout: 60_000 }),
      importButton.click(),
    ]);
    report.httpStatus = importResponse.status();
    const requestBody = importResponse.request().postDataJSON();
    assert.equal(requestBody.mode, "questions-and-key", "the UI must request combined question-and-key import mode");
    assert.equal(requestBody.sources?.length, 1);
    assert.equal(requestBody.sources[0].kind, "combined");

    const startPayload = await importResponse.json().catch(() => ({}));
    if (importResponse.status() !== 202 || !startPayload.jobId) {
      report.status = "failed before provider job";
      report.teacherError = startPayload.error || `Import endpoint returned HTTP ${importResponse.status()}.`;
      throw new Error("The application did not start a pollable question-and-key import job.");
    }

    const startedAt = Date.now();
    let job = null;
    while (Date.now() - startedAt < JOB_TIMEOUT_MS) {
      const pollResponse = await adminContext.request.get(`${BASE_URL}/api/grading/import/${encodeURIComponent(startPayload.jobId)}`, {
        timeout: 30_000,
        headers: { "Cache-Control": "no-cache" },
      });
      const snapshot = await pollResponse.json().catch(() => ({}));
      if (!pollResponse.ok) {
        throw new Error(`Administrator job poll returned HTTP ${pollResponse.status}; admin-only diagnostic access is required for this test.`);
      }
      if (snapshot.status !== "working") {
        job = snapshot;
        break;
      }
      await sleep(1_500);
    }
    if (!job) throw new Error("The import job exceeded the twelve-minute test deadline.");

    report.elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
    report.teacherError = job.error || undefined;
    report.diagnostic = job.diagnostic || undefined;
    report.questionCount = Array.isArray(job.questions) ? job.questions.length : 0;
    report.warningCount = Array.isArray(job.warnings) ? job.warnings.length : 0;

    // Refuse to publish any diagnostic if the provider echoed the credential despite the
    // server-side scrubber. The action log and step summary must never contain the key.
    if (report.diagnostic && API_KEY && String(report.diagnostic).includes(API_KEY)) {
      report.status = "failed — diagnostic redaction guard";
      throw new Error("The administrator diagnostic contained the configured credential; it was withheld from the report.");
    }

    if (job.status === "done" && report.questionCount > 0) {
      await page.locator(".imported-questions-review").waitFor({ state: "visible", timeout: 60_000 });
      report.status = "passed";
    } else {
      report.status = job.status === "failed" ? "provider/import failed" : "failed — no questions in draft";
      throw new Error(job.error || `The job finished as ${job.status} but returned no draft questions.`);
    }
  } catch (error) {
    if (report.status === "not run") report.status = "failed";
    report.reason = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
  } finally {
    appendSummary(report);
    if (teacherContext) await teacherContext.close().catch(() => {});
    if (adminContext) await adminContext.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await stopServer(server);
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`Unexpected test harness failure: ${redact(error instanceof Error ? error.message : error)}`);
  process.exitCode = 1;
});
