#!/usr/bin/env node
/**
 * Reads an exam paper into a draft through the product's own importer, and reports where the reading came
 * from: the file's own text layer, or the model's eyes.
 *
 *   node tools/text-layer-test.cjs --base http://127.0.0.1:3163 --sheet exam.pdf
 *
 * Exit codes: 0 = a draft came back, 1 = anything else.
 */
const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const BASE = (flag("base", process.env.BASE || "http://127.0.0.1:3000")).replace(/\/$/, "");
const SHEET = path.resolve(flag("sheet", ""));
const USER = flag("user", "teacher");
const PASSWORD = flag("password", "123456789");
// A different exam each run: the importer remembers the last read of an exam for 90 seconds so a
// double submission is not paid for twice, and a test that reuses the id would measure that guard
// instead of the import.
const EXAM = flag("exam", `exam-textlayer-${Date.now().toString(36)}`);

let cookie = "";
const call = (route, init = {}) => fetch(`${BASE}${route}`, {
  ...init,
  headers: {
    ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}),
    ...(cookie ? { cookie } : {}),
  },
});

(async () => {
  if (!SHEET || !fs.existsSync(SHEET)) {
    console.error("--sheet <file.pdf> is required");
    process.exit(1);
  }
  const login = await call("/api/auth/login", { method: "POST", body: JSON.stringify({ username: USER, password: PASSWORD }) });
  cookie = (login.headers.get("set-cookie") || "").split(/,(?=[^;]+=)/).map((part) => part.split(";")[0].trim()).filter(Boolean).join("; ");
  if (!login.ok) {
    console.error(`login failed: ${login.status}`);
    process.exit(1);
  }
  console.log(`1. signed in as ${USER}`);

  const form = new FormData();
  form.set("id", "file_text_layer_test");
  form.set("file", new Blob([fs.readFileSync(SHEET)], { type: "application/pdf" }), path.basename(SHEET));
  const upload = await call("/api/files", { method: "POST", body: form });
  if (!upload.ok) {
    console.error(`upload failed: ${upload.status}`);
    process.exit(1);
  }
  console.log(`2. uploaded ${path.basename(SHEET)}`);

  /* A dedicated exam, saved through the product's own workspace route, so this run is not stopped by
   * the 90-second "already read" guard on a shared demo exam — that guard is correct behaviour, and a
   * test that trips it would be measuring the guard instead of the import. */
  const workspace = await (await call("/api/workspace")).json();
  const data = workspace.data || workspace;
  const already = (data.exams || []).some((item) => item.id === EXAM);
  if (!already) {
    data.exams = [
      ...(data.exams || []),
      { id: EXAM, title: "آزمون خوانده‌شده از PDF", classId: (data.classes?.[0] || {}).id || "", date: new Date().toISOString().slice(0, 10), questions: [], totalScore: 0, status: "draft" },
    ];
    const saved = await call("/api/workspace", { method: "PUT", body: JSON.stringify({ data }) });
    if (!saved.ok) {
      console.error(`could not create the exam: ${saved.status} ${(await saved.text()).slice(0, 200)}`);
      process.exit(1);
    }
    console.log(`   · exam ${EXAM} created for this run`);
  }

  const started = await call("/api/grading/import", {
    method: "POST",
    body: JSON.stringify({ examId: EXAM, mode: "questions-and-key", sources: [{ storedId: "file_text_layer_test", kind: "combined" }] }),
  });
  const began = await started.json();
  if (!began.jobId) {
    console.error(`import did not start: ${started.status} ${JSON.stringify(began).slice(0, 300)}`);
    process.exit(1);
  }
  console.log(`3. job ${began.jobId} started`);

  let job = null;
  const steps = new Set();
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    job = await (await call(`/api/grading/import/${began.jobId}`)).json();
    if (job.step) steps.add(job.step);
    if (job.status && job.status !== "working") break;
  }
  for (const step of steps) console.log(`   · ${step}`);
  console.log(`4. job ${job?.status}`);
  if (job?.status !== "done") {
    console.error(JSON.stringify(job).slice(0, 800));
    process.exit(1);
  }
  const questions = job.questions || [];
  console.log(`   questions read: ${questions.length}`);
  for (const question of questions.slice(0, 12)) {
    console.log(`   ${question.number}. [${question.type}] ${String(question.prompt || "").slice(0, 70)}`);
  }
  if (job.warnings?.length) {
    console.log("   warnings:");
    for (const warning of job.warnings.slice(0, 6)) console.log(`     – ${warning}`);
  }
  process.exit(questions.length ? 0 : 1);
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
