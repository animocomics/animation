#!/usr/bin/env node
"use strict";

/*
 * A one-run, real-app acceptance test for the exact question-and-answer-key upload path.
 * Provider/model/key are selected by environment; credentials are saved only through
 * Nomreh's admin API and never printed. The document is supplied as --pdf and uploaded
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
const PROVIDER = process.env.NOMREH_LIVE_PROVIDER || "gapgpt";
const MODEL = process.env.NOMREH_LIVE_MODEL || (PROVIDER === "kaya" ? "" : "gemini-2.5-flash");
const PROVIDER_LABELS = { gapgpt: "GapGPT", kaya: "Kaya AI" };
const PROVIDER_LABEL = PROVIDER_LABELS[PROVIDER] || PROVIDER;
const API_KEY_ENV = { gapgpt: "GAPGPT_API_KEY", kaya: "KAYAAI_API_KEY" }[PROVIDER] || "";
const MIN_ANSWER_COVERAGE_PERCENT = 100;
const MIN_MARK_COVERAGE_PERCENT = 100;
const PDF_NAME = "امتحان نهایی فیزیک 3 دوازدهم تجربی دی 97 + پاسخ.pdf";
const API_KEY = API_KEY_ENV ? process.env[API_KEY_ENV] || "" : "";
const ADMIN_USERNAME = process.env.NOMREH_ADMIN_USERNAME || "live-admin";
const ADMIN_PASSWORD = process.env.NOMREH_ADMIN_PASSWORD || "LiveTestAdmin123";
const TEACHER_USERNAME = process.env.NOMREH_TEACHER_USERNAME || "live-teacher";
const TEACHER_PASSWORD = process.env.NOMREH_TEACHER_PASSWORD || "LiveTestTeacher123";
const START_TIMEOUT_MS = 240_000;
const JOB_TIMEOUT_MS = 12 * 60_000;

function redact(value) {
  let text = String(value ?? "");
  if (API_KEY) text = text.split(API_KEY).join("[API KEY REDACTED]");
  for (const secret of [ADMIN_PASSWORD, TEACHER_PASSWORD]) {
    if (secret) text = text.split(secret).join("[LOGIN SECRET REDACTED]");
  }
  return text
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "[API KEY REDACTED]")
    .replace(/AIza[A-Za-z0-9_-]{10,}/g, "[API KEY REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, "Bearer [API KEY REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 600);
}

function isUsableAnswer(question) {
  const answer = typeof question?.answer === "string" ? question.answer.trim() : "";
  return Boolean(answer) && !/(?:ناخوانا|نامشخص|unreadable|illegible|unclear)/i.test(answer);
}

function hasUsableMark(question) {
  return typeof question?.maxScore === "number" && Number.isFinite(question.maxScore) && question.maxScore > 0;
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

async function browserApi(page, url, { method = "GET", body } = {}) {
  return page.evaluate(async ({ url, method, body }) => {
    const response = await fetch(url, {
      method,
      cache: "no-store",
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    return {
      ok: response.ok,
      status: response.status,
      payload: await response.json().catch(() => ({})),
    };
  }, { url, method, body });
}

async function browserUiState(page) {
  if (!page) return null;
  try {
    return await page.evaluate(() => {
      const text = (selector) => document.querySelector(selector)?.textContent?.trim().slice(0, 120) || "";
      const bodyText = document.body?.innerText || "";
      return {
        path: window.location.pathname,
        readyState: document.readyState,
        activeStep: text(".wizard-step.active strong"),
        examTitle: text(".wizard-heading h2"),
        gradingRootMounted: Boolean(document.querySelector(".grading-wizard-page")),
        importerMounted: Boolean(document.querySelector(".question-source-importer")),
        workspaceLoadingVisible: Boolean(document.querySelector(".workspace-loading")),
        mainText: document.querySelector("main.page-content")?.innerText?.slice(0, 240) || "",
        suspenseFallbackVisible: bodyText.includes("در حال آماده‌سازی فضای تصحیح"),
        loginFormVisible: Boolean(document.querySelector(".login-form")),
        nextScriptCount: document.querySelectorAll('script[src*="/_next/"]').length,
        serviceConnected: Boolean(document.querySelector(".connection-pill.connected")),
      };
    });
  } catch {
    return null;
  }
}

function appendSummary(report) {
  const lines = [
    `## Live app test — ${PROVIDER_LABEL} / ${MODEL}`,
    "",
    `- Provider/model: \`${PROVIDER}\` / \`${MODEL}\``,
    `- Acceptance target: the document-reported question count matches the draft; ${MIN_ANSWER_COVERAGE_PERCENT}% usable answers; ${MIN_MARK_COVERAGE_PERCENT}% positive question-mark coverage`,
    `- Secret available to the runner: **${report.secretPresent ? "yes (value hidden)" : "no"}**`,
    `- PDF: \`${PDF_NAME}\` from \`origin/main\``,
    ...(report.pdfSha256 ? [`- PDF SHA-256: \`${report.pdfSha256}\``] : []),
    "- App path: step 2 → “سؤال و کلید در یک فایل” → combined source → “ساخت پیش‌نویس سؤال و کلید”",
    `- Result: **${report.status || "not run"}**`,
  ];
  if (report.stage) lines.push(`- Stage: ${redact(report.stage)}`);
  if (report.loginTransport) lines.push(`- Teacher login transport: ${report.loginTransport}`);
  if (report.teacherLoginHttpStatus !== undefined) lines.push(`- Teacher login response: HTTP ${report.teacherLoginHttpStatus}; content-type=${redact(report.teacherLoginContentType || "missing")}`);
  if (report.sessionCookie !== undefined) lines.push(`- Browser session cookie: ${redact(JSON.stringify(report.sessionCookie))}`);
  if (report.currentUserHttpStatus !== undefined) lines.push(`- Session check: HTTP ${report.currentUserHttpStatus}; role=${redact(report.currentUserRole || "missing")}`);
  if (report.seededExamPersisted !== undefined) lines.push(`- Disposable exam persisted: ${report.seededExamPersisted ? "yes" : "no"}`);
  if (report.gradingPageStatus !== undefined) lines.push(`- Grading page response: HTTP ${report.gradingPageStatus}`);
  if (report.uiState) lines.push(`- Grading UI state: ${redact(JSON.stringify(report.uiState))}`);
  if (report.browserErrors?.length) lines.push(`- Browser runtime errors: ${report.browserErrors.map(redact).join("; ")}`);
  if (report.browserNetworkErrors?.length) lines.push(`- Browser request failures: ${report.browserNetworkErrors.map(redact).join("; ")}`);
  if (report.browserHttpErrors?.length) lines.push(`- Browser/API HTTP errors: ${report.browserHttpErrors.map(redact).join("; ")}`);
  if (report.gradingWorkspaceResponses?.length) lines.push(`- Grading workspace reads: ${report.gradingWorkspaceResponses.map(redact).join("; ")}`);
  if (report.uploadedFileName) lines.push(`- File selected in the real upload UI: \`${redact(report.uploadedFileName)}\` (${redact(report.uploadedSourceKind || "role unknown")})`);
  if (report.httpStatus) lines.push(`- Import start response: HTTP ${report.httpStatus}`);
  if (report.questionCount !== undefined) lines.push(`- Draft questions returned: ${report.questionCount}`);
  if (report.expectedQuestionCount !== undefined) lines.push(`- Whole-document question count reported by the model: ${report.expectedQuestionCount}`);
  if (report.questionsWithAnswer !== undefined) lines.push(`- Questions with a usable non-empty reference answer: ${report.questionsWithAnswer}/${report.questionCount} (${report.answerCoveragePercent}%; missing: ${report.questionsMissingAnswer})`);
  if (report.questionsWithMark !== undefined) lines.push(`- Questions with a positive numeric mark: ${report.questionsWithMark}/${report.questionCount} (${report.markCoveragePercent}%; total marks: ${report.totalMaxScore})`);
  if (report.warningCount !== undefined) lines.push(`- Import warnings: ${report.warningCount}`);
  if (report.questionRecoverySummary) lines.push(`- Targeted question recovery: ${redact(report.questionRecoverySummary)}`);
  if (report.inputTokens !== undefined || report.outputTokens !== undefined) {
    lines.push(`- Provider usage: ${report.inputTokens ?? 0} input tokens; ${report.outputTokens ?? 0} output tokens`);
  }
  if (report.malformedJsonBatchCount !== undefined) lines.push(`- Malformed/truncated question JSON batches recovered: ${report.malformedJsonBatchCount}; empty question batches: ${report.emptyBatchCount}`);
  if (report.malformedAnswerKeyBatchCount !== undefined) lines.push(`- Malformed/truncated answer-key JSON batches recovered: ${report.malformedAnswerKeyBatchCount}; empty answer-key batches: ${report.emptyAnswerKeyBatchCount}`);
  if (report.elapsedSeconds !== undefined) lines.push(`- Elapsed: ${report.elapsedSeconds}s`);
  if (report.teacherError) lines.push(`- Teacher-safe result: ${redact(report.teacherError)}`);
  if (report.diagnostic) lines.push(`- Redacted administrator diagnostic: ${redact(report.diagnostic)}`);
  if (report.reason) lines.push(`- Test detail: ${redact(report.reason)}`);
  const text = `${lines.join("\n")}\n`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (process.env.NOMREH_LIVE_REPORT_PATH) appendFileSync(process.env.NOMREH_LIVE_REPORT_PATH, `${text}\n`);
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
  let page;
  let dataDir;

  try {
    report.stage = "checking the configured Actions secret";
    if (!API_KEY_ENV) throw new Error(`Unsupported live provider: ${PROVIDER}.`);
    if (!API_KEY) {
      report.status = "blocked — missing secret";
      throw new Error(`The GitHub Actions secret for ${API_KEY_ENV} was not provided; no provider request was made.`);
    }
    if (API_KEY.length < 12) throw new Error("The configured API key is shorter than the app's minimum accepted length; no provider request was made.");
    if (!MODEL.trim()) throw new Error(`A model ID must be selected for ${PROVIDER_LABEL}; no provider request was made.`);
    report.stage = "validating the requested PDF";
    const pdfPath = parsePdfArgument();
    report.pdfSha256 = createHash("sha256").update(readFileSync(pdfPath)).digest("hex");
    dataDir = mkdtempSync(path.join(os.tmpdir(), `nomreh-${PROVIDER}-live-`));

    report.stage = "starting the isolated Nomreh app";
    const appEnv = { ...process.env };
    // The web process only needs the encrypted key saved through /api/provider; do not
    // inherit the Actions secret into its environment or child process.
    delete appEnv.GAPGPT_API_KEY;
    delete appEnv.KAYAAI_API_KEY;
    Object.assign(appEnv, {
      NODE_ENV: "production",
      NOMREH_COOKIE_SECURE: "0",
      NOMREH_DATA_DIR: dataDir,
      NOMREH_ADMIN_USERNAME: ADMIN_USERNAME,
      NOMREH_ADMIN_PASSWORD: ADMIN_PASSWORD,
      NOMREH_TEACHER_USERNAME: TEACHER_USERNAME,
      NOMREH_TEACHER_PASSWORD: TEACHER_PASSWORD,
      NOMREH_OUTBOUND_WINDOW_LIMIT: "100000",
      PORT: new URL(BASE_URL).port || "3187",
      HOSTNAME: "0.0.0.0",
    });
    server = spawn(process.execPath, [path.join(ROOT, ".next/standalone/server.js")], {
      cwd: ROOT,
      env: appEnv,
      stdio: "ignore",
    });
    // Do not stream or print server output: the redacted job poll is the diagnostic source.
    await waitForServer(server);

    report.stage = "opening the headless browser";
    browser = await chromium.launch({ headless: true });
    adminContext = await browser.newContext();
    teacherContext = await browser.newContext();

    report.stage = "authenticating the isolated administrator account";
    const adminLogin = await adminContext.request.post(`${BASE_URL}/api/auth/login`, {
      data: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
      timeout: 30_000,
    });
    const adminUser = await responseJson(adminLogin, "Administrator login");
    assert.equal(adminUser.user?.role, "admin", "the seeded administrator account must authenticate as admin");

    report.stage = `saving ${PROVIDER_LABEL} and ${MODEL} through the admin app API`;
    const saveProvider = await adminContext.request.post(`${BASE_URL}/api/provider`, {
      data: { provider: PROVIDER, model: MODEL, apiKey: API_KEY },
      timeout: 30_000,
    });
    const providerPayload = await responseJson(saveProvider, "Saving the selected provider/model in Nomreh");
    assert.equal(providerPayload.status?.provider, PROVIDER, `Nomreh must store ${PROVIDER_LABEL} as the provider`);
    assert.equal(providerPayload.status?.model, MODEL, `Nomreh must store the exact ${MODEL} model`);
    assert.equal(providerPayload.status?.configured, true, "Nomreh must be able to decrypt the saved API key");

    report.stage = "authenticating the teacher through Nomreh's visible login form";
    page = await teacherContext.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => {
      if (!Array.isArray(report.browserErrors)) report.browserErrors = [];
      if (report.browserErrors.length < 5) report.browserErrors.push(error.message);
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      if (!Array.isArray(report.browserErrors)) report.browserErrors = [];
      if (report.browserErrors.length < 5) report.browserErrors.push(message.text());
    });
    page.on("requestfailed", (request) => {
      let pathname = "unknown";
      try { pathname = new URL(request.url()).pathname; } catch { /* Keep only a safe path label. */ }
      if (!pathname.startsWith("/_next/") && !pathname.startsWith("/api/")) return;
      if (!Array.isArray(report.browserNetworkErrors)) report.browserNetworkErrors = [];
      if (report.browserNetworkErrors.length < 5) report.browserNetworkErrors.push(`${pathname}: ${request.failure()?.errorText || "request failed"}`);
    });
    page.on("response", (response) => {
      let pathname = "unknown";
      try { pathname = new URL(response.url()).pathname; } catch { /* Keep only a safe path label. */ }
      if (report.stage === "opening step 2 of the real question-and-answer-key upload UI" && pathname === "/api/workspace") {
        if (!Array.isArray(report.gradingWorkspaceResponses)) report.gradingWorkspaceResponses = [];
        if (report.gradingWorkspaceResponses.length < 5) report.gradingWorkspaceResponses.push(`HTTP ${response.status()}`);
      }
      if ((!pathname.startsWith("/api/") && !pathname.startsWith("/_next/")) || response.status() < 400) return;
      if (!Array.isArray(report.browserHttpErrors)) report.browserHttpErrors = [];
      if (report.browserHttpErrors.length < 8) report.browserHttpErrors.push(`${pathname}: HTTP ${response.status()}`);
    });
    await page.goto(`${BASE_URL}/login?next=%2Fgrading`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.getByLabel("نام کاربری", { exact: true }).fill(TEACHER_USERNAME);
    await page.getByLabel("رمز عبور", { exact: true }).fill(TEACHER_PASSWORD);
    const [teacherLogin] = await Promise.all([
      page.waitForResponse((response) => {
        const request = response.request();
        const pathname = new URL(response.url()).pathname;
        return request.method() === "POST" && (pathname === "/api/auth/login" || pathname === "/api/auth/login/form");
      }, { timeout: 30_000 }),
      page.getByRole("button", { name: "ورود به فضای کاری" }).click(),
    ]);
    const loginPath = new URL(teacherLogin.url()).pathname;
    report.teacherLoginHttpStatus = teacherLogin.status();
    report.teacherLoginContentType = teacherLogin.headers()["content-type"]?.split(";")[0] || "missing";
    if (loginPath === "/api/auth/login") {
      // When the React form has hydrated, it submits through the JSON endpoint. Let the
      // app consume its own response body and verify the resulting session after navigation;
      // reading the same body here can race the form's full-page redirect in Chromium.
      report.loginTransport = "React-enhanced form (JSON)";
    } else {
      // Before hydration (or with JavaScript unavailable), the same visible form
      // submits natively to the no-JavaScript route and receives a session cookie.
      report.loginTransport = "native HTML form (POST/redirect)";
      assert.equal(teacherLogin.status(), 303, "the visible form should receive the app's redirect after login");
      assert.equal(teacherLogin.headers().location, "/grading", "the form must redirect the teacher to the grading workspace");
    }
    await page.waitForURL((url) => url.pathname === "/grading", { timeout: 60_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 60_000 });
    const sessionCookies = await teacherContext.cookies(BASE_URL);
    const sessionCookie = sessionCookies.find((cookie) => cookie.name === "nomreh_session");
    report.sessionCookie = sessionCookie ? {
      present: true,
      secure: sessionCookie.secure,
      sameSite: sessionCookie.sameSite,
      httpOnly: sessionCookie.httpOnly,
      domain: sessionCookie.domain,
      path: sessionCookie.path,
    } : { present: false };
    const currentUserResult = await browserApi(page, "/api/auth/me");
    report.currentUserHttpStatus = currentUserResult.status;
    report.currentUserRole = currentUserResult.payload.user?.role || "missing";
    if (!currentUserResult.ok) throw new Error(`Checking the teacher session after login failed (HTTP ${currentUserResult.status}).`);
    assert.equal(currentUserResult.payload.user?.role, "teacher", "the upload must use a teacher session, like the real workspace flow");
    await page.locator(".connection-pill.connected").waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForFunction(async () => {
      try {
        const response = await fetch("/api/workspace", { cache: "no-store" });
        if (!response.ok) return false;
        const payload = await response.json();
        return Boolean(payload.data) && Number(payload.revision) > 0;
      } catch {
        return false;
      }
    }, null, { timeout: 120_000 });

    const statusResult = await browserApi(page, "/api/provider");
    if (!statusResult.ok) throw new Error(`Reading the provider from the teacher session failed (HTTP ${statusResult.status}).`);
    assert.equal(statusResult.payload.status?.provider, PROVIDER);
    assert.equal(statusResult.payload.status?.model, MODEL);
    assert.equal(statusResult.payload.status?.configured, true);

    report.stage = "seeding a disposable exam in the isolated teacher workspace";
    const examId = `live-gapgpt-${Date.now()}`;
    const exam = makeExam(examId);
    let saved = false;
    for (let attempt = 0; attempt < 4 && !saved; attempt += 1) {
      const workspaceResult = await browserApi(page, "/api/workspace");
      if (!workspaceResult.ok) throw new Error(`Loading the isolated teacher workspace failed (HTTP ${workspaceResult.status}).`);
      const workspace = workspaceResult.payload;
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
      const saveResult = await browserApi(page, "/api/workspace", {
        method: "POST",
        body: { data: nextData, expectedRevision: workspace.revision || 0 },
      });
      if (saveResult.ok) saved = true;
      else if (saveResult.status !== 409) throw new Error(`Saving the temporary exam failed (HTTP ${saveResult.status}): ${redact(saveResult.payload?.error || "unknown workspace error")}`);
      else await sleep(500);
    }
    if (!saved) throw new Error("The temporary exam could not be saved after workspace revision conflicts.");
    const savedWorkspace = await browserApi(page, "/api/workspace");
    if (!savedWorkspace.ok) throw new Error(`Verifying the temporary exam save failed (HTTP ${savedWorkspace.status}).`);
    report.seededExamPersisted = Boolean(savedWorkspace.payload.data?.exams?.some((item) => item.id === examId));
    assert.equal(report.seededExamPersisted, true, "the temporary exam must be present in the teacher's saved workspace before opening the UI");

    report.stage = "opening step 2 of the real question-and-answer-key upload UI";
    const gradingPageResponse = await page.goto(`${BASE_URL}/grading?exam=${encodeURIComponent(examId)}&step=2`, { waitUntil: "networkidle", timeout: 120_000 });
    report.gradingPageStatus = gradingPageResponse?.status() ?? 0;
    await page.locator(".workspace-loading").waitFor({ state: "hidden", timeout: 120_000 });
    await page.locator(".grading-wizard-page").waitFor({ state: "visible", timeout: 60_000 });
    await page.locator(".connection-pill.connected").waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForFunction((examTitle) => {
      const activeStep = document.querySelector(".wizard-step.active strong")?.textContent?.trim();
      const renderedTitle = document.querySelector(".wizard-heading h2")?.textContent?.trim();
      return activeStep === "سؤال‌ها و بارم" && renderedTitle === examTitle;
    }, exam.title, { timeout: 120_000 });
    report.uiState = await browserUiState(page);
    await page.locator(".question-source-importer").waitFor({ state: "visible", timeout: 60_000 });

    // Use the actual combined upload control; do not call the import API directly.
    report.stage = "uploading the main-branch PDF with the combined-source button";
    const combinedUpload = page.getByRole("button", { name: "سؤال و کلید در یک فایل", exact: true });
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 30_000 }),
      combinedUpload.click(),
    ]);
    await chooser.setFiles(pdfPath);
    await page.locator(".question-source-file").first().waitFor({ state: "visible", timeout: 60_000 });
    const fileName = await page.locator(".question-source-file-name strong").first().innerText();
    assert.match(fileName, /امتحان نهایی فیزیک 3 دوازدهم تجربی دی 97 \+ پاسخ\.pdf/);
    report.uploadedFileName = fileName;
    const selectedKind = await page.locator(".question-source-role select").first().inputValue();
    report.uploadedSourceKind = selectedKind;
    assert.equal(selectedKind, "combined", "the file must be marked سؤال و کلید با هم");

    report.stage = "starting the combined questions-and-key import in the app";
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

    report.stage = "polling the same job as administrator for its redacted provider diagnostic";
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
    report.expectedQuestionCount = Number.isInteger(job.expectedQuestionCount)
      ? job.expectedQuestionCount
      : undefined;
    report.inputTokens = Number.isFinite(job.usage?.inputTokens) ? job.usage.inputTokens : undefined;
    report.outputTokens = Number.isFinite(job.usage?.outputTokens) ? job.usage.outputTokens : undefined;
    report.questionsWithAnswer = Array.isArray(job.questions)
      ? job.questions.filter(isUsableAnswer).length
      : 0;
    report.questionsWithMark = Array.isArray(job.questions)
      ? job.questions.filter(hasUsableMark).length
      : 0;
    report.totalMaxScore = Array.isArray(job.questions)
      ? job.questions.reduce((sum, question) => sum + (hasUsableMark(question) ? question.maxScore : 0), 0)
      : 0;
    const warnings = Array.isArray(job.warnings) ? job.warnings.filter((warning) => typeof warning === "string") : [];
    report.warningCount = warnings.length;
    report.questionRecoverySummary = warnings.filter((warning) =>
      warning.startsWith("بازیابی هدفمند سؤال‌ها:")
      || warning.startsWith("پس از بررسی پیش‌نویس,")
      || warning.startsWith("بازیابی هدفمند متوقف شد؛")
      || warning.startsWith("بازخوانی سؤال‌های ردشده متوقف شد؛")
      || warning.startsWith("شمارهٔ سؤال‌های "),
    ).join("; ");
    report.questionsMissingAnswer = Math.max(0, report.questionCount - report.questionsWithAnswer);
    report.answerCoveragePercent = report.questionCount
      ? Math.round((report.questionsWithAnswer / report.questionCount) * 100)
      : 0;
    report.markCoveragePercent = report.questionCount
      ? Math.round((report.questionsWithMark / report.questionCount) * 100)
      : 0;
    report.malformedJsonBatchCount = warnings.filter((warning) => warning.includes("پاسخ JSON مدل کامل نبود")).length;
    report.emptyBatchCount = warnings.filter((warning) => warning.includes("این دسته سؤال کامل و قابل استفاده‌ای برنگرداند")).length;
    report.malformedAnswerKeyBatchCount = warnings.filter((warning) => warning.includes("پاسخ JSON کلید کامل نبود")).length;
    report.emptyAnswerKeyBatchCount = warnings.filter((warning) => warning.includes("این دسته مدرک کلید کامل و قابل‌اعتباری برنگرداند")).length;

    // Refuse to publish any diagnostic if the provider echoed the credential despite the
    // server-side scrubber. The action log and step summary must never contain the key.
    if (report.diagnostic && API_KEY && String(report.diagnostic).includes(API_KEY)) {
      report.status = "failed — diagnostic redaction guard";
      throw new Error("The administrator diagnostic contained the configured credential; it was withheld from the report.");
    }

    if (job.status === "done" && report.questionCount > 0) {
      if (!Number.isInteger(report.expectedQuestionCount) || report.expectedQuestionCount < 1) {
        report.status = "failed — missing whole-document question count";
        throw new Error("The single-document read did not report how many questions it saw; completeness cannot be checked without a hard-coded count.");
      }
      if (report.questionCount !== report.expectedQuestionCount) {
        report.status = "failed — incomplete question coverage";
        throw new Error(`The model counted ${report.expectedQuestionCount} questions in the PDF but returned ${report.questionCount}; the import must not pass with missing or extra rows.`);
      }
      if (report.answerCoveragePercent < MIN_ANSWER_COVERAGE_PERCENT) {
        report.status = "failed — incomplete answer-key coverage";
        throw new Error(`Only ${report.questionsWithAnswer}/${report.questionCount} questions have usable non-empty reference answers; required ${MIN_ANSWER_COVERAGE_PERCENT}% coverage. The combined-source import did not meet the accuracy requirement.`);
      }
      if (report.markCoveragePercent < MIN_MARK_COVERAGE_PERCENT) {
        report.status = "failed — incomplete question-mark coverage";
        throw new Error(`Only ${report.questionsWithMark}/${report.questionCount} questions have a positive numeric mark; required ${MIN_MARK_COVERAGE_PERCENT}% coverage. The combined-source import did not read all question marks.`);
      }
      report.stage = "verifying that the real app displayed the imported draft for teacher review";
      await page.locator(".imported-questions-review").waitFor({ state: "visible", timeout: 60_000 });
      report.status = "passed";
      report.stage = "completed";
    } else {
      report.status = job.status === "failed" ? "provider/import failed" : "failed — no questions in draft";
      throw new Error(job.error || `The job finished as ${job.status} but returned no draft questions.`);
    }
  } catch (error) {
    if (report.status === "not run") report.status = "failed";
    if (page && !report.uiState) report.uiState = await browserUiState(page);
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
