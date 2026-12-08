#!/usr/bin/env node
/**
 * Runs one sheet through the real grading pipeline and prints what came back.
 *
 * It drives the product the way a teacher does — the same endpoints, the same session, the same
 * job polling — so a pass here means the platform's own plumbing works, not that a mock was called.
 * Pair it with `tools/grade-standin.cjs` to answer "does it work?" without a provider key.
 *
 *   node tools/pipeline-test.cjs --base http://127.0.0.1:3163 --sheet ./sheet.jpg
 *   node tools/pipeline-test.cjs --base … --sheet ./paper.pdf --user teacher --password 123456789
 *
 * Exit codes: 0 = a normalised result with a score, 1 = anything else.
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
const USER = flag("user", process.env.SHOT_USER || "teacher");
const PASSWORD = flag("password", process.env.SHOT_PASSWORD || "123456789");
const EXAM = flag("exam", "");
const KEEP = argv.includes("--keep");

const TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".pdf": "application/pdf" };

/* The session cookie has to be carried by hand: this script fetches the JSON API directly, and
 * fetch has no cookie jar. Doing it explicitly keeps the test independent of any browser. */
let cookie = "";

async function call(path, init = {}) {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    /* FormData must set its own content-type (it carries the multipart boundary); JSON bodies get
     * theirs here, because fetch has no cookie jar and no cookie has to be set by hand either. */
    headers: {
      ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...(init.headers || {}),
    },
  });
  return response;
}

function json(response) {
  return response.json().catch(() => ({}));
}

(async () => {
  if (!SHEET || !fs.existsSync(SHEET)) {
    console.error("--sheet <file.jpg|png|pdf> is required and must exist");
    process.exit(1);
  }
  const type = TYPES[path.extname(SHEET).toLowerCase()];
  if (!type) {
    console.error(`unsupported file type: ${path.extname(SHEET)}`);
    process.exit(1);
  }

  /* 1 — sign in */
  const login = await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: USER, password: PASSWORD }),
  });
  const setCookie = login.headers.get("set-cookie") || "";
  cookie = setCookie.split(/,(?=[^;]+=)/).map((part) => part.split(";")[0].trim()).filter(Boolean).join("; ");
  if (!login.ok || !cookie) {
    console.error(`login failed: ${login.status} ${JSON.stringify(await json(login)).slice(0, 200)}`);
    process.exit(1);
  }
  console.log(`1. signed in as ${USER}`);

  /* 2 — upload the sheet through the product's own file route */
  const form = new FormData();
  form.set("id", "file_pipeline_test");
  form.set("file", new Blob([fs.readFileSync(SHEET)], { type }), path.basename(SHEET));
  const upload = await call("/api/files", { method: "POST", body: form });
  if (!upload.ok) {
    console.error(`upload failed: ${upload.status} ${JSON.stringify(await json(upload)).slice(0, 200)}`);
    process.exit(1);
  }
  console.log(`2. uploaded ${path.basename(SHEET)} (${Math.round(fs.statSync(SHEET).size / 1024)} KB)`);

  /* 3 — pick the exam the sheet belongs to */
  const workspace = await json(await call("/api/workspace"));
  const exams = workspace?.data?.exams || [];
  if (!exams.length) {
    console.error("the workspace has no exam to grade against (seed data missing?)");
    process.exit(1);
  }
  const exam = EXAM ? exams.find((item) => item.id === EXAM) : exams[0];
  if (!exam) {
    console.error(`no exam with id ${EXAM}; have: ${exams.map((item) => item.id).join(", ")}`);
    process.exit(1);
  }
  const submission = exam.submissions.find((item) => item.status !== "approved") || exam.submissions[0];
  console.log(`3. exam ${exam.id} · ${exam.questions.length} question(s) · submission ${submission.id}`);

  /* 4 — grade it. The request body is the same one the wizard sends. */
  const payload = {
    examId: exam.id,
    submissionId: submission.id,
    exam: {
      title: exam.title,
      subject: exam.subject,
      passScore: exam.passScore ?? 10,
      settings: exam.settings,
      questions: exam.questions.map((question, index) => ({
        id: question.id,
        number: question.number ?? index + 1,
        type: question.type ?? "short_answer",
        prompt: question.prompt,
        maxScore: question.maxScore,
        answer: question.answer ?? "",
        options: question.options ?? [],
        acceptedAnswers: question.acceptedAnswers ?? [],
        partialCredit: question.partialCredit ?? false,
        errorCarriedForward: question.errorCarriedForward ?? false,
        rubric: question.rubric ?? [],
      })),
    },
    student: { name: submission.studentName || "", code: submission.studentCode || "" },
    files: [{ storedId: "file_pipeline_test", name: path.basename(SHEET), type }],
  };
  const started = await call("/api/grade", { method: "POST", body: JSON.stringify(payload) });
  const startBody = await json(started);
  if (!startBody.jobId) {
    console.error(`grading did not start: ${started.status} ${JSON.stringify(startBody).slice(0, 300)}`);
    process.exit(1);
  }
  console.log(`4. job ${startBody.jobId} started`);

  /* 5 — poll until the job leaves "working" */
  let job = null;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    job = await json(await call(`/api/grading/import/${startBody.jobId}`));
    if (job.status && job.status !== "working") break;
  }
  console.log(`5. job ${job?.status} — ${job?.step || ""}`);
  if (job?.status !== "done" || !job.result) {
    console.error(JSON.stringify(job, null, 1).slice(0, 1500));
    process.exit(1);
  }

  /* 6 — what a teacher would see */
  const result = job.result;
  console.log("");
  console.log(`   score        ${result.totalScore} / ${result.maxScore}`);
  console.log(`   questions    ${result.questions.map((question) => `${question.score}/${question.maxScore}`).join("  ")}`);
  console.log(`   confidence   ${result.overallConfidence}${result.verification ? ` · second pass: ${result.verification}` : ""}`);
  console.log(`   flags        ${(result.flags || []).map((flag_) => flag_.type).join(", ") || "none"}`);
  for (const flag_ of result.flags || []) console.log(`     – ${flag_.message}`);
  console.log("");
  console.log(result.summary);

  if (KEEP) fs.writeFileSync("pipeline-result.json", JSON.stringify(job, null, 1));
  const scored = Number.isFinite(result.totalScore) && result.questions.every((question) => Number.isFinite(question.score));
  process.exit(scored ? 0 : 1);
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
