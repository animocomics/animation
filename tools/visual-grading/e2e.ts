import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyIdentityMatch } from "../../lib/roster";
import type { Exam, GradingResult, SchoolClass, Submission, WorkspaceData } from "../../lib/types";
import { examAverage, gradedSubmissions, totalExamScore } from "../../lib/utils";

const FIXTURES = path.join(__dirname, "fixtures");
const SCENARIO = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8")) as {
  title: string;
  subject: string;
  className: string;
  grade: string;
  academicYear: string;
  examDate: string;
  passScore: number;
  duration: number;
  answerKeyFile: string;
  questions: Array<{
    number: number;
    type: "multiple_choice";
    prompt: string;
    maxScore: number;
    answer: string;
    options: string[];
    acceptedAnswers: string[];
    rubric: Array<{ label: string; description: string; points: number }>;
  }>;
  students: Array<{ name: string; code: string; file: string; answers: string[] }>;
};

const BASE = (process.env.BASE || "http://127.0.0.1:3000").replace(/\/$/, "");
const TEACHER_PASSWORD = process.env.NOMREH_TEACHER_PASSWORD || "";
const ADMIN_PASSWORD = process.env.NOMREH_ADMIN_PASSWORD || "";
const STANDIN_LOG = process.env.STANDIN_LOG || "";
const IMAGE_TYPE = "image/png";

if (!TEACHER_PASSWORD || !ADMIN_PASSWORD) throw new Error("The isolated E2E account passwords were not provided by the runner.");

interface Session {
  username: string;
  cookie: string;
}
interface ApiResult<T = Record<string, unknown>> {
  response: Response;
  body: T;
}
interface JobSnapshot {
  jobId?: string;
  status?: string;
  step?: string;
  error?: string;
  diagnostic?: string;
  questions?: Exam["questions"];
  warnings?: string[];
  result?: GradingResult;
}

function freshId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

async function api<T = Record<string, unknown>>(
  session: Session | null,
  route: string,
  init: RequestInit = {},
): Promise<ApiResult<T>> {
  const isJson = typeof init.body === "string";
  const response = await fetch(`${BASE}${route}`, {
    ...init,
    headers: {
      ...(isJson ? { "content-type": "application/json" } : {}),
      ...(session?.cookie ? { cookie: session.cookie } : {}),
      ...(init.headers || {}),
    },
  });
  let body: T;
  try { body = await response.json() as T; }
  catch { body = {} as T; }
  return { response, body };
}

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie") || "";
  return header
    .split(/,(?=[^;]+=)/)
    .map((part) => part.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

async function login(username: string, password: string, role: string): Promise<Session> {
  const result = await api<{ user?: { username: string; role: string }; error?: string }>(null, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  const cookie = cookieFrom(result.response);
  assert.equal(result.response.status, 200, `${username} login failed: ${result.body.error || result.response.status}`);
  assert.ok(cookie.includes("nomreh_session="), `${username} login did not set the session cookie`);
  assert.equal(result.body.user?.username, username);
  assert.equal(result.body.user?.role, role);
  const session = { username, cookie };
  const me = await api<{ user?: { username: string; role: string } | null }>(session, "/api/auth/me");
  assert.equal(me.response.status, 200);
  assert.equal(me.body.user?.username, username, `${username} session did not persist after login`);
  assert.equal(me.body.user?.role, role);
  return session;
}

async function saveWorkspace(session: Session, data: WorkspaceData, expectedRevision: number): Promise<number> {
  const result = await api<{ revision?: number; error?: string }>(session, "/api/workspace", {
    method: "POST",
    body: JSON.stringify({ data, expectedRevision }),
  });
  assert.equal(result.response.status, 200, `workspace save failed: ${result.body.error || result.response.status}`);
  assert.ok(Number.isInteger(result.body.revision), "workspace save did not return an integer revision");
  return result.body.revision!;
}

async function upload(session: Session, fileName: string, storedId: string): Promise<{ size: number; file: string }> {
  const file = path.join(FIXTURES, fileName);
  assert.ok(fs.existsSync(file), `visual fixture missing: ${fileName}; run tools/visual-grading/create-fixtures.cjs`);
  const bytes = fs.readFileSync(file);
  const form = new FormData();
  form.set("id", storedId);
  form.set("file", new Blob([bytes], { type: IMAGE_TYPE }), fileName);
  const result = await api<{ ok?: boolean; error?: string }>(session, "/api/files", { method: "POST", body: form });
  assert.equal(result.response.status, 201, `file upload failed for ${fileName}: ${result.body.error || result.response.status}`);
  assert.equal(result.body.ok, true);
  return { size: bytes.length, file };
}

async function pollJob(session: Session, jobId: string, label: string): Promise<JobSnapshot> {
  let last: JobSnapshot = {};
  for (let attempt = 0; attempt < 240; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 125));
    const result = await api<JobSnapshot>(session, `/api/grading/import/${encodeURIComponent(jobId)}`);
    assert.equal(result.response.status, 200, `${label} job poll failed: ${result.body.error || result.response.status}`);
    last = result.body;
    if (last.status && last.status !== "working") return last;
  }
  throw new Error(`${label} timed out; last step: ${last.step || "unknown"}`);
}

function gradePayload(exam: Exam, submission: Submission) {
  return {
    examId: exam.id,
    submissionId: submission.id,
    exam: {
      title: exam.title,
      subject: exam.subject,
      passScore: exam.passScore,
      settings: exam.settings,
      questions: exam.questions,
    },
    student: { name: submission.studentName, code: submission.studentCode },
    files: submission.files.map(({ name, type, storedId }) => ({ name, type, storedId })),
  };
}

function expectedFor(student: (typeof SCENARIO.students)[number]) {
  const scores = SCENARIO.questions.map((question, index) => student.answers[index] === question.answer ? question.maxScore : 0);
  const maxScore = SCENARIO.questions.reduce((sum, question) => sum + question.maxScore, 0);
  const totalScore = scores.reduce((sum, score) => sum + score, 0);
  return { scores, maxScore, totalScore, percentage: Math.round((totalScore / maxScore) * 1000) / 10 };
}

function readStandinLog() {
  assert.ok(STANDIN_LOG && fs.existsSync(STANDIN_LOG), "the local model stand-in did not write its image-receipt log");
  return fs.readFileSync(STANDIN_LOG, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as {
    mode: string;
    imageCount: number;
    studentCode?: string;
    expectedScores?: number[];
    deliberatelyWrongRawScores?: number[];
    accepted?: boolean;
  });
}

async function main() {
  for (const fileName of [SCENARIO.answerKeyFile, ...SCENARIO.students.map((student) => student.file)]) {
    const file = path.join(FIXTURES, fileName);
    assert.ok(fs.existsSync(file), `missing PNG fixture ${fileName}`);
    assert.equal(fs.readFileSync(file).subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${fileName} is not a PNG`);
  }
  assert.equal(SCENARIO.questions.length, 4);
  assert.equal(SCENARIO.students.length, 3);
  assert.ok(SCENARIO.students.every((student) => student.answers.length === SCENARIO.questions.length));

  // Login, role separation, and the protected workspace route all use the real production handlers.
  const unauthenticatedWorkspace = await api(null, "/api/workspace");
  assert.equal(unauthenticatedWorkspace.response.status, 401, "workspace unexpectedly allowed an unauthenticated request");
  const badLogin = await api<{ error?: string }>(null, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: "teacher", password: "not-the-test-password" }),
  });
  assert.equal(badLogin.response.status, 401, "wrong password was accepted");
  const teacher = await login("teacher", TEACHER_PASSWORD, "teacher");
  const wrongRole = await api<{ error?: string }>(teacher, "/api/admin/usage");
  assert.equal(wrongRole.response.status, 403, "teacher unexpectedly reached the administrator usage endpoint");
  const admin = await login("admin", ADMIN_PASSWORD, "admin");
  const adminHome = await api(admin, "/api/admin/usage");
  assert.equal(adminHome.response.status, 200, `admin could not open the usage page API: ${(adminHome.body as { error?: string }).error || adminHome.response.status}`);
  console.log("PASS login: anonymous and wrong-password access rejected; teacher/admin sessions and role boundaries verified.");

  // Smoke the authenticated pages served by the production Next.js build.
  const pages = ["/grading", "/review", "/reports", "/classes", "/exams"];
  for (const route of pages) {
    const page = await fetch(`${BASE}${route}`, { headers: { cookie: teacher.cookie }, redirect: "manual" });
    assert.equal(page.status, 200, `${route} did not render for the authenticated teacher (${page.status})`);
    assert.match(page.headers.get("content-type") || "", /text\/html/i, `${route} did not return HTML`);
  }
  console.log(`PASS pages: ${pages.join(", ")} returned authenticated HTML.`);

  const loaded = await api<{ data: WorkspaceData | null; revision: number; error?: string }>(teacher, "/api/workspace");
  assert.equal(loaded.response.status, 200);
  const now = new Date().toISOString();
  const classId = freshId("visual-class");
  const examId = freshId("visual-exam");
  const sourceId = freshId("visual-source");
  const schoolClass: SchoolClass = {
    id: classId,
    name: SCENARIO.className,
    grade: SCENARIO.grade,
    subject: SCENARIO.subject,
    academicYear: SCENARIO.academicYear,
    students: SCENARIO.students.map((student) => ({ id: freshId("visual-student"), name: student.name, code: student.code, active: true })),
    createdAt: now,
    updatedAt: now,
  };
  const answerKey = await upload(teacher, SCENARIO.answerKeyFile, sourceId);
  const source = {
    id: sourceId,
    storedId: sourceId,
    name: SCENARIO.answerKeyFile,
    type: IMAGE_TYPE,
    size: answerKey.size,
    kind: "combined" as const,
  };
  const exam: Exam = {
    id: examId,
    title: SCENARIO.title,
    subject: SCENARIO.subject,
    classId,
    className: SCENARIO.className,
    date: new Date().toISOString().slice(0, 10),
    passScore: SCENARIO.passScore,
    duration: SCENARIO.duration,
    status: "draft",
    questions: [],
    questionSources: [source],
    settings: { gradingMode: "fast", reviewThreshold: 0.7, anonymize: false, requireApproval: true, instructions: "" },
    submissions: [],
    createdAt: now,
    updatedAt: now,
  };
  const original = loaded.body.data;
  let workspace: WorkspaceData = {
    exams: [...(original?.exams || []), exam],
    classes: [...(original?.classes || []), schoolClass],
    settings: original?.settings || {
      provider: "kaya",
      model: "nomreh-visual-fixture",
      gradingMode: "fast",
      reviewThreshold: 0.7,
      anonymize: false,
      requireApproval: true,
    },
  };
  let revision = await saveWorkspace(teacher, workspace, loaded.body.revision);

  // Import the combined question-and-key PNG through the product's actual upload/import/job routes.
  const importStart = await api<JobSnapshot>(teacher, "/api/grading/import", {
    method: "POST",
    body: JSON.stringify({ examId, mode: "questions-and-key", sources: [{ storedId: sourceId, kind: "combined" }] }),
  });
  assert.equal(importStart.response.status, 202, `image import did not start: ${importStart.body.error || importStart.response.status}`);
  assert.ok(importStart.body.jobId, "question/key image import returned no job id");
  const imported = await pollJob(teacher, importStart.body.jobId!, "question/key image import");
  assert.equal(imported.status, "done", `question/key image import failed: ${imported.error || imported.step || "unknown"}`);
  assert.equal(
    imported.questions?.length,
    SCENARIO.questions.length,
    `not all four questions survived import; questions=${JSON.stringify(imported.questions)}; warnings=${JSON.stringify(imported.warnings)}`,
  );
  assert.ok(imported.warnings?.some((warning) => /fixture|آزمایش/.test(warning)), "the importer did not disclose that this was a deterministic fixture");
  for (const [index, expectedQuestion] of SCENARIO.questions.entries()) {
    const actual: Exam["questions"][number] = imported.questions![index];
    assert.equal(actual.number, expectedQuestion.number);
    assert.equal(actual.prompt, expectedQuestion.prompt);
    assert.equal(actual.answer, expectedQuestion.answer, `answer key for Q${expectedQuestion.number} was not imported`);
    assert.deepEqual(actual.options, expectedQuestion.options);
    assert.equal(actual.maxScore, expectedQuestion.maxScore);
    assert.equal(actual.rubric.reduce((sum, criterion) => sum + criterion.points, 0), expectedQuestion.maxScore);
  }
  console.log("PASS image import: 4 questions, options, answer key, and 2-point rubrics returned through the real import job.");

  // Prepare three separate image submissions, then prove the teacher-confirmation gate blocks grading.
  const submissions: Submission[] = [];
  for (const [index, student] of SCENARIO.students.entries()) {
    const storedId = freshId("visual-sheet");
    const uploaded = await upload(teacher, student.file, storedId);
    const rosterStudent = schoolClass.students[index];
    submissions.push({
      id: freshId("visual-submission"),
      studentId: rosterStudent.id,
      studentName: rosterStudent.name,
      studentCode: rosterStudent.code,
      identityStatus: "matched",
      identitySource: "roster",
      files: [{ id: storedId, storedId, name: student.file, type: IMAGE_TYPE, size: uploaded.size }],
      status: "uploaded",
      audit: [{ id: freshId("visual-audit"), at: new Date().toISOString(), actor: "teacher", action: "بارگذاری برگهٔ تصویری آزمایشی", details: student.file }],
    });
  }

  exam.questions = imported.questions!;
  exam.questionsImported = true;
  exam.questionsNeedReview = true;
  exam.questionImportWarnings = imported.warnings || [];
  exam.submissions = submissions;
  exam.status = "draft";
  revision = await saveWorkspace(teacher, workspace, revision);

  const blocked = await api<{ error?: string }>(teacher, "/api/grade", {
    method: "POST",
    body: JSON.stringify(gradePayload(exam, submissions[0])),
  });
  assert.equal(blocked.response.status, 409, "grading was not blocked before the teacher reviewed the imported questions/key");
  assert.match(blocked.body.error || "", /تأیید نشده/);
  console.log("PASS teacher gate: grading remained blocked until the imported draft was explicitly confirmed.");

  // Mirror the teacher confirming the draft in the actual grading workflow.
  exam.questionsNeedReview = false;
  exam.status = "ready";
  revision = await saveWorkspace(teacher, workspace, revision);

  for (const [index, student] of SCENARIO.students.entries()) {
    const submission = submissions[index];
    const gradeStart = await api<JobSnapshot>(teacher, "/api/grade", {
      method: "POST",
      headers: { "Idempotency-Key": `visual-${student.code}-${randomUUID()}` },
      body: JSON.stringify(gradePayload(exam, submission)),
    });
    assert.ok([200, 202].includes(gradeStart.response.status), `${student.name}: grading did not start (${gradeStart.response.status}): ${gradeStart.body.error || "no detail"}`);
    assert.ok(gradeStart.body.jobId, `${student.name}: grading returned no job id`);
    const graded = await pollJob(teacher, gradeStart.body.jobId!, `${student.name} grading`);
    if (graded.status !== "done") {
      const adminDiagnostic = await api<JobSnapshot>(admin, `/api/grading/import/${encodeURIComponent(gradeStart.body.jobId!)}`);
      assert.fail(`${student.name}: grading job failed: ${graded.error || graded.step || "unknown"}; admin diagnostic=${adminDiagnostic.body.diagnostic || adminDiagnostic.body.error || "not exposed"}`);
    }
    assert.ok(graded.result, `${student.name}: job did not return a grade result`);

    const expected = expectedFor(student);
    const result = graded.result!;
    assert.equal(result.questions.length, SCENARIO.questions.length, `${student.name}: not every answer was represented`);
    assert.deepEqual(result.questions.map((question) => question.extractedAnswer), student.answers, `${student.name}: image-to-answer mapping changed`);
    assert.deepEqual(result.questions.map((question) => question.score), expected.scores, `${student.name}: objective scores do not match the key`);
    assert.equal(result.totalScore, expected.totalScore, `${student.name}: total score is wrong`);
    assert.equal(result.maxScore, expected.maxScore);
    assert.equal(result.percentage, expected.percentage);
    assert.equal(result.verification, "not_requested", "fast mode unexpectedly made an automatic second audit call");

    const matched = applyIdentityMatch(submission, result, schoolClass);
    assert.equal(matched.identityStatus, "matched", `${student.name}: result did not match the right class roster row`);
    assert.equal(matched.studentId, schoolClass.students[index].id);
    assert.equal(matched.studentName, student.name);
    assert.equal(matched.studentCode, student.code);
    const saved: Submission = {
      ...matched,
      audit: [...matched.audit, {
        id: freshId("visual-audit"),
        at: new Date().toISOString(),
        actor: "ai",
        action: "تصحیح آزمون تصویری آزمایشی",
        details: `${result.model} · ${result.totalScore}/${result.maxScore}`,
      }],
    };
    exam.submissions = exam.submissions.map((item) => item.id === submission.id ? saved : item);
    exam.status = "review";
    revision = await saveWorkspace(teacher, workspace, revision);
    const reloadedAfterEachStudent = await api<{ data?: WorkspaceData | null }>(teacher, "/api/workspace");
    assert.equal(reloadedAfterEachStudent.response.status, 200);
    const savedRow = reloadedAfterEachStudent.body.data?.exams.find((item) => item.id === examId)?.submissions.find((item) => item.id === submission.id);
    assert.ok(savedRow?.result, `${student.name}: result was not saved to the workspace after reload`);
    assert.equal(savedRow.result!.totalScore, expected.totalScore);
    console.log(`  ${student.name} (${student.code}): ${result.totalScore}/${result.maxScore} · ${result.questions.map((question) => question.score).join("+")}`);
  }

  // Re-read from the server as the reports and gradebook screens do after a fresh page load.
  const persisted = await api<{ data?: WorkspaceData | null; revision?: number }>(teacher, "/api/workspace");
  assert.equal(persisted.response.status, 200);
  const finalExam = persisted.body.data?.exams.find((item) => item.id === examId);
  const finalClass = persisted.body.data?.classes.find((item) => item.id === classId);
  assert.ok(finalExam && finalClass, "the class or exam disappeared from the persisted workspace");
  assert.equal(finalExam.questions.length, 4);
  assert.equal(totalExamScore(finalExam), 8);
  const reportRows = gradedSubmissions(finalExam);
  assert.equal(reportRows.length, 3, "all three completed submissions should be report eligible");
  assert.deepEqual(reportRows.map((submission) => submission.result!.totalScore), [8, 4, 0]);
  assert.equal(examAverage(finalExam), 50, "the persisted report average should be 50 percent");
  for (const student of SCENARIO.students) {
    const saved = reportRows.find((submission) => submission.studentCode === student.code);
    assert.ok(saved?.result, `gradebook row missing for ${student.code}`);
    assert.equal(saved.studentName, student.name);
    assert.equal(finalClass.students.some((roster) => roster.id === saved.studentId && roster.name === student.name), true);
  }
  console.log("PASS persistence/report: 3 named students, all score rows, and the 50% class average survived a fresh workspace read.");

  // The administrator can see the three completed grading jobs; a teacher cannot see that endpoint.
  const usage = await api<{ summary?: { jobs?: number }; providers?: Array<{ model: string; jobs: number }> }>(admin, "/api/admin/usage");
  assert.equal(usage.response.status, 200);
  assert.ok(Number(usage.body.summary?.jobs) >= 3, "the administrator usage page did not record the grading jobs");
  console.log(`PASS admin usage: ${usage.body.summary?.jobs} job(s) visible to admin; teacher access remains forbidden.`);

  const standin = readStandinLog();
  const imports = standin.filter((entry) => entry.mode === "question-import");
  const grades = standin.filter((entry) => entry.mode === "grading");
  assert.equal(imports.length, 1, `expected one key/source image import call, saw ${imports.length}`);
  assert.ok(imports[0].imageCount >= 1, "the question-and-answer PNG did not reach the import model transport");
  assert.equal(grades.length, 3, `fast mode should use exactly one grading call per student; saw ${grades.length}`);
  assert.ok(grades.every((entry) => entry.imageCount >= 1), "one or more student PNGs did not reach the grading model transport");
  assert.deepEqual(grades.map((entry) => entry.studentCode), SCENARIO.students.map((student) => student.code));
  assert.ok(grades.every((entry) => Array.isArray(entry.deliberatelyWrongRawScores)), "the adversarial model-score fixture was not used");
  console.log("PASS image transport/cost policy: 1 source-image call + 3 student-image calls; fast mode made no second-pass calls.");

  for (const session of [teacher, admin]) {
    await api(session, "/api/auth/logout", { method: "POST" });
    const afterLogout = await api<{ user?: unknown | null }>(session, "/api/auth/me");
    assert.equal(afterLogout.body.user, null, `${session.username} session remained valid after logout`);
  }
  console.log("PASS logout: teacher and admin sessions were revoked.");
  console.log("\nAll visual grading integration checks passed.");
  console.log("Important: the local fixture model verifies platform wiring and deterministic scoring only; it is not an OCR or Gemma accuracy benchmark.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
});
