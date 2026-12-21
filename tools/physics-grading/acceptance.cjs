#!/usr/bin/env node
"use strict";

/* Live, non-stand-in end-to-end smoke test on synthetic typed fixtures for selected Dey 1401 Physics 3 questions. */
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const scenario = require("./scenario.json");

const ROOT = path.resolve(__dirname, "../..");
const APP_SCRIPT = path.join(ROOT, ".next", "standalone", "server.js");
const API_KEY = process.env.GEMINI_API_KEY || "";
const MODEL = process.env.NOMREH_PHYSICS_MODEL || "gemini-2.5-flash";
const REPORT_PATH = process.env.NOMREH_LIVE_REPORT_PATH || "";
const JOB_TIMEOUT_MS = 12 * 60 * 1000;
const POLL_INTERVAL_MS = 1500;

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : "";
}

function redact(value) {
  let text = String(value ?? "");
  if (API_KEY) text = text.split(API_KEY).join("[API KEY REDACTED]");
  return text
    .replace(/AIza[0-9A-Za-z_-]{8,}/g, "[API KEY REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "[API KEY REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, "Bearer [API KEY REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 700);
}

function writeReport(markdown) {
  if (REPORT_PATH) {
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, `${markdown.trim()}\n`, { mode: 0o600 });
  }
  console.log(markdown);
}

function sourceHash(pdfPath) {
  const bytes = fs.readFileSync(pdfPath);
  return createHash("sha256").update(bytes).digest("hex");
}

function validateScenario() {
  assert.equal(scenario.sourcePdf.sha256, "841bb72596bb8ff166d43ccff8b26f94ff23fa219b2709b22329b4bb1a9be77b");
  assert.equal(scenario.questions.length, 8);
  const total = scenario.questions.reduce((sum, question) => {
    const rubricTotal = question.rubric.reduce((subtotal, criterion) => subtotal + criterion.points, 0);
    assert.ok(Math.abs(rubricTotal - question.maxScore) < 0.001, `Q${question.number} rubric does not sum to its printed score`);
    return sum + question.maxScore;
  }, 0);
  assert.equal(Math.round(total * 100) / 100, scenario.selectedMaxScore);
  assert.equal(scenario.students.length, 3);
  for (const student of scenario.students) {
    assert.equal(student.answers.length, scenario.questions.length, `${student.id} needs one answer row per selected question`);
    assert.equal(student.expectedScores.length, scenario.questions.length, `${student.id} needs one reference score per selected question`);
    assert.equal(Math.round(student.expectedScores.reduce((sum, score) => sum + score, 0) * 100) / 100, student.expectedTotal);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("could not reserve a local port"));
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function startApp(port, env) {
  const child = spawn(process.execPath, [APP_SCRIPT], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => { output = `${output}${chunk.toString("utf8")}`.slice(-18000); });
  }
  child.on("error", (error) => { output = `${output}\n${error.stack || error.message}`.slice(-18000); });
  return { child, port, get output() { return output; } };
}

async function waitForApp(app, timeoutMs = 90000) {
  const until = Date.now() + timeoutMs;
  let last = "server not ready";
  while (Date.now() < until) {
    if (app.child.exitCode !== null) throw new Error(`The isolated app exited before /health was ready: ${redact(app.output)}`);
    try {
      const response = await fetch(`http://127.0.0.1:${app.port}/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`The isolated app was not ready: ${last}; ${redact(app.output)}`);
}

async function stopApp(app) {
  if (!app || app.child.exitCode !== null) return;
  app.child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => app.child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]);
  if (app.child.exitCode === null) app.child.kill("SIGKILL");
}

function cookieFrom(response) {
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") || ""];
  return setCookies
    .flatMap((header) => header.split(/,(?=[^;]+=)/))
    .map((part) => part.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

async function api(baseUrl, session, route, { method = "GET", body, headers = {} } = {}) {
  const isJson = body !== undefined && typeof body !== "string" && !(body instanceof FormData);
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    ...(body === undefined ? {} : { body: isJson ? JSON.stringify(body) : body }),
    headers: {
      ...(isJson ? { "Content-Type": "application/json" } : {}),
      ...(session?.cookie ? { Cookie: session.cookie } : {}),
      ...headers,
    },
  });
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

async function login(baseUrl, username, password, expectedRole) {
  const { response, payload } = await api(baseUrl, null, "/api/auth/login", {
    method: "POST",
    body: { username, password },
  });
  const cookie = cookieFrom(response);
  assert.equal(response.status, 200, `${username} login failed: ${redact(payload.error || response.status)}`);
  assert.ok(cookie.includes("nomreh_session="), `${username} session cookie was not set`);
  assert.equal(payload.user?.role, expectedRole, `${username} has the wrong role`);
  return { username, cookie };
}

async function saveWorkspace(baseUrl, teacher, data, revision) {
  const { response, payload } = await api(baseUrl, teacher, "/api/workspace", {
    method: "POST",
    body: { data, expectedRevision: revision },
  });
  assert.equal(response.status, 200, `workspace save failed: ${redact(payload.error || response.status)}`);
  assert.ok(Number.isInteger(payload.revision), "workspace save returned no revision");
  return payload.revision;
}

async function uploadSheet(baseUrl, teacher, fixturePath, storedId, displayName) {
  const bytes = fs.readFileSync(fixturePath);
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${displayName} is not a PNG`);
  const form = new FormData();
  form.set("id", storedId);
  form.set("file", new Blob([bytes], { type: "image/png" }), displayName);
  const { response, payload } = await api(baseUrl, teacher, "/api/files", { method: "POST", body: form });
  assert.equal(response.status, 201, `upload failed: ${redact(payload.error || response.status)}`);
  return { size: bytes.length, name: displayName, storedId, type: "image/png" };
}

function gradePayload(exam, student, file) {
  return {
    examId: exam.id,
    submissionId: student.id,
    exam: {
      title: exam.title,
      subject: exam.subject,
      passScore: exam.passScore,
      settings: exam.settings,
      questions: exam.questions,
    },
    student: { name: student.name, code: student.code },
    files: [{ name: file.name, type: file.type, storedId: file.storedId }],
  };
}

async function pollGrade(baseUrl, teacher, admin, jobId, studentName) {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  let last = {};
  while (Date.now() < deadline) {
    const { response, payload } = await api(baseUrl, teacher, `/api/grading/import/${encodeURIComponent(jobId)}`);
    assert.equal(response.status, 200, `${studentName} job poll failed: ${redact(payload.error || response.status)}`);
    last = payload;
    if (last.status !== "working") break;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  if (last.status === "working" || !last.status) throw new Error(`${studentName} grading exceeded the twelve-minute deadline.`);
  if (last.status !== "done") {
    const adminSnapshot = await api(baseUrl, admin, `/api/grading/import/${encodeURIComponent(jobId)}`);
    const detail = adminSnapshot.payload?.diagnostic || last.error || last.step || `job status ${last.status}`;
    throw new Error(`${studentName} grading job ${last.status}: ${redact(detail)}`);
  }
  if (!last.result) throw new Error(`${studentName} grading job finished without a result.`);
  return last.result;
}

function formatScores(scores) {
  return scores.map((score) => Number.isFinite(score) ? score.toFixed(2).replace(/\.00$/, "") : "n/a").join(" · ");
}

async function main() {
  const pdfArgument = argument("--pdf");
  const fixturesArgument = argument("--fixtures");
  const pdfPath = pdfArgument ? path.resolve(pdfArgument) : "";
  const fixtureDir = fixturesArgument ? path.resolve(fixturesArgument) : "";
  const started = new Date().toISOString();
  const rows = [];
  let app;
  let tempRoot;
  let status = "failed";
  let failure = "";
  try {
    validateScenario();
    if (!API_KEY) throw new Error("GEMINI_API_KEY is not configured; no provider request was made.");
    if (process.env.NOMREH_GRADE_STANDIN) throw new Error("The grading stand-in must be unset for this live smoke test.");
    if (!pdfPath || !fs.existsSync(pdfPath)) throw new Error("The main-branch reference PDF path is missing.");
    if (!fixtureDir || !fs.existsSync(fixtureDir)) throw new Error("Sample PNG fixtures are missing; run create-fixtures.cjs first.");
    if (!fs.existsSync(APP_SCRIPT)) throw new Error("The production app is not built; run build:source and build:assets first.");

    const actualHash = sourceHash(pdfPath);
    assert.equal(actualHash, scenario.sourcePdf.sha256, "the downloaded reference PDF is not the pinned main-branch exam");
    console.log(`Reference verified: ${scenario.sourcePdf.path} (${actualHash})`);
    console.log(`Live provider: Gemini / ${MODEL}; grading stand-in is disabled.`);

    const tempRootName = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-physics-grade-"));
    tempRoot = tempRootName;
    const dataDirectory = path.join(tempRoot, "data");
    const passwords = {
      admin: `PhysicsAdmin-${randomUUID()}`,
      teacher: `PhysicsTeacher-${randomUUID()}`,
    };
    const secret = `physics-grade-${randomUUID()}-${randomUUID()}`;
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const serverEnv = { ...process.env };
    for (const name of ["GEMINI_API_KEY", "OPENROUTER_API_KEY", "TOKENROUTER_API_KEY", "GAPGPT_API_KEY", "KAYAAI_API_KEY"]) delete serverEnv[name];
    Object.assign(serverEnv, {
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      NOMREH_DATA_DIR: dataDirectory,
      NOMREH_SECRET_KEY: secret,
      NOMREH_ADMIN_PASSWORD: passwords.admin,
      NOMREH_TEACHER_PASSWORD: passwords.teacher,
      NOMREH_OUTBOUND_WINDOW_LIMIT: "10000",
      NOMREH_GRADE_STANDIN: "",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
    });

    app = startApp(port, serverEnv);
    await waitForApp(app);
    const admin = await login(baseUrl, "admin", passwords.admin, "admin");
    const teacher = await login(baseUrl, "teacher", passwords.teacher, "teacher");

    const providerSave = await api(baseUrl, admin, "/api/provider", {
      method: "POST",
      body: { provider: "gemini", model: MODEL, apiKey: API_KEY },
    });
    assert.equal(providerSave.response.status, 200, `provider configuration failed: ${redact(providerSave.payload.error || providerSave.response.status)}`);
    assert.equal(providerSave.payload.status?.provider, "gemini");
    assert.equal(providerSave.payload.status?.model, MODEL);

    const loaded = await api(baseUrl, teacher, "/api/workspace");
    assert.equal(loaded.response.status, 200, `teacher workspace unavailable: ${redact(loaded.payload.error || loaded.response.status)}`);
    const now = new Date().toISOString();
    const exam = {
      id: `physics-1401-${randomUUID()}`,
      title: scenario.title,
      subject: scenario.subject,
      className: "نمونهٔ مصنوعی برای smoke test فیزیک ۳",
      date: "1401/10/17",
      passScore: 0,
      duration: 120,
      status: "ready",
      questions: scenario.questions,
      questionsImported: true,
      questionsNeedReview: false,
      questionImportWarnings: [],
      settings: {
        gradingMode: "fast",
        reviewThreshold: 0.7,
        anonymize: true,
        requireApproval: true,
        instructions: "در این smoke test مصنوعی، هر معیار بارم را جداگانه با rubric انتخاب‌شده بسنج؛ پاسخِ ثبت‌نشده نمره ندارد.",
      },
      submissions: [],
      createdAt: now,
      updatedAt: now,
    };
    const workspace = {
      exams: [...(loaded.payload.data?.exams || []), exam],
      classes: loaded.payload.data?.classes || [],
      settings: {
        provider: "gemini",
        model: MODEL,
        gradingMode: "fast",
        reviewThreshold: 0.7,
        anonymize: true,
        requireApproval: true,
      },
    };
    let revision = await saveWorkspace(baseUrl, teacher, workspace, loaded.payload.revision);

    for (const student of scenario.students) {
      const fixturePath = path.join(fixtureDir, `${student.id}.png`);
      assert.ok(fs.existsSync(fixturePath), `missing generated fixture ${path.basename(fixturePath)}`);
      const file = await uploadSheet(baseUrl, teacher, fixturePath, `physics-${student.id}-${randomUUID()}`, `${student.id}.png`);
      const start = await api(baseUrl, teacher, "/api/grade", {
        method: "POST",
        headers: { "Idempotency-Key": `physics-${student.id}-${randomUUID()}` },
        body: gradePayload(exam, student, file),
      });
      assert.ok([200, 202].includes(start.response.status), `${student.name}: /api/grade returned ${start.response.status}: ${redact(start.payload.error || "no detail")}`);
      assert.ok(start.payload.jobId, `${student.name}: /api/grade returned no job id`);
      const result = start.payload.status === "done"
        ? start.payload.result
        : await pollGrade(baseUrl, teacher, admin, start.payload.jobId, student.name);
      assert.ok(result && Array.isArray(result.questions), `${student.name}: grade result has no question scores`);

      const expectedIds = scenario.questions.map((question) => question.id);
      const actualIds = result.questions.map((question) => question.questionId);
      const actualIdSet = new Set(actualIds);
      const byId = new Map(result.questions.map((question) => [question.questionId, question]));
      const actualScores = scenario.questions.map((question) => {
        const graded = byId.get(question.id);
        return graded && typeof graded.score === "number" && Number.isFinite(graded.score) ? graded.score : null;
      });
      const actualTotal = typeof result.totalScore === "number" && Number.isFinite(result.totalScore) ? result.totalScore : null;
      const actualMax = typeof result.maxScore === "number" && Number.isFinite(result.maxScore) ? result.maxScore : null;
      const mismatches = [];
      if (actualIds.length !== expectedIds.length || actualIdSet.size !== expectedIds.length || expectedIds.some((id) => !actualIdSet.has(id))) {
        mismatches.push(`question IDs expected [${expectedIds.join(", ")}], got [${actualIds.join(", ")}]`);
      }
      if (actualScores.some((score, index) => score === null || Math.abs(score - student.expectedScores[index]) > 1e-9)) {
        mismatches.push(`per-question expected [${formatScores(student.expectedScores)}], got [${formatScores(actualScores)}]`);
      }
      if (actualTotal === null || Math.abs(actualTotal - student.expectedTotal) > 1e-9) {
        mismatches.push(`total expected ${student.expectedTotal}, got ${actualTotal === null ? "n/a" : actualTotal}`);
      }
      if (actualMax === null || Math.abs(actualMax - scenario.selectedMaxScore) > 1e-9) {
        mismatches.push(`maximum expected ${scenario.selectedMaxScore}, got ${actualMax === null ? "n/a" : actualMax}`);
      }
      const row = {
        student: student.id,
        expected: student.expectedTotal,
        actual: actualTotal,
        expectedScores: student.expectedScores,
        actualScores,
        needsReview: result.questions.filter((question) => question.needsReview).length,
        flags: Array.isArray(result.flags) ? result.flags.length : 0,
        usage: result.usage || { inputTokens: 0, outputTokens: 0 },
        mismatch: mismatches.join("; "),
      };
      rows.push(row);
      console.log(`${student.id}: ${actualTotal}/${actualMax}; question scores ${formatScores(actualScores)}; usage ${row.usage.inputTokens}/${row.usage.outputTokens} tokens`);
      if (mismatches.length) console.error(`${student.id} mismatch: ${mismatches.join("; ")}`);

      // Continue after a score mismatch to collect evidence for every sample. A provider/job
      // failure throws above and stops here, avoiding repeated requests against a broken account.
    }

    const failures = rows.filter((row) => row.mismatch);
    status = failures.length === 0 ? "passed" : "failed — scores differ from synthetic reference";
    if (failures.length) {
      failure = failures.map((row) => `${row.student}: ${row.mismatch}`).join(" | ");
      throw new Error(failure);
    }
  } catch (error) {
    failure = redact(error instanceof Error ? error.message : error);
    if (!status.startsWith("failed —")) status = "failed";
  } finally {
    await stopApp(app);
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
    const lines = [
      "## Physics 3 — Dey 1401 live grading smoke test (synthetic fixtures)",
      "",
      `- Status: **${status}**`,
      `- Source: ${scenario.sourcePdf.path} (SHA-256 ${scenario.sourcePdf.sha256})`,
      `- Provider/model: Gemini / ${MODEL} (real provider; stand-in disabled)`,
      `- Scope: ${scenario.questions.length} selected questions, maximum ${scenario.selectedMaxScore}/${scenario.paperMaxScore} marks; three synthetic typeset answer images, not real student scripts.`,
      `- Started: ${started}`,
      "",
      "| Sample | Expected | Actual | Per-question scores (Q1, Q3, Q4, Q6, Q7, Q12, Q17, Q18) | Review flags | Tokens in/out | Result |",
      "|---|---:|---:|---|---:|---:|---|",
      ...rows.map((row) => `| ${row.student} | ${row.expected} | ${row.actual === null ? "n/a" : row.actual} | ${formatScores(row.actualScores)} | ${row.needsReview} | ${row.usage.inputTokens}/${row.usage.outputTokens} | ${row.mismatch ? `Mismatch: ${row.mismatch}` : "exact match"} |`),
      "",
      failure ? `Failure detail: ${failure}` : "All three synthetic score vectors and totals matched the rubric-derived reference exactly.",
      "",
      "This smoke test uses synthetic, clean typeset samples—not real student records. It is not a measurement of accuracy on real answers or handwriting, and it does not cover all 19 questions or other providers/models.",
      "Q12 follows the pinned question's 37-degree and sin(37)=0.6 data, yielding 0.5 micrometers. Its printed solution line appears to say sin(45) in the first ratio but substitutes 0.6 immediately afterward; the reported erratum has not been verified against this pinned source.",
    ];
    writeReport(lines.join("\n"));
  }

  if (status !== "passed") process.exitCode = 1;
}

main().catch((error) => {
  const detail = redact(error instanceof Error ? error.stack || error.message : error);
  writeReport([
    "## Physics 3 — Dey 1401 live grading smoke test (synthetic fixtures)",
    "",
    "- Status: **failed before completion**",
    `- Provider/model: Gemini / ${MODEL}`,
    `- Detail: ${detail}`,
    "- No local stand-in is accepted by this test.",
  ].join("\n"));
  console.error(detail);
  process.exitCode = 1;
});
