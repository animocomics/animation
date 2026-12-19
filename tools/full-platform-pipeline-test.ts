#!/usr/bin/env node
/**
 * Exercises the teacher-facing question/key source (combined exam PDF or separate answer key) →
 * student file → graded result → persistent workspace/report path through the product's own API.
 *
 * The only substitutes are the last model hops (see tools/import-standin.cjs and
 * tools/grade-standin.cjs). This checks product wiring and persistence, not OCR/grading accuracy.
 *
 *   npx tsx tools/full-platform-pipeline-test.ts \
 *     --base http://127.0.0.1:3163 \
 *     --questions /tmp/exam.pdf \
 *     --sheet /tmp/student.png \
 *     --expect-question 'حاصل جمع دو و دو'
 *
 * For the key-only route, omit --questions and provide an answer-key image/PDF. The runner seeds
 * one teacher-authored question, imports only the key file, then sends the student sheet for grading:
 *   npx tsx tools/full-platform-pipeline-test.ts --base http://127.0.0.1:3163 \\
 *     --answer-key /tmp/key.png --sheet /tmp/student.png
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { applyIdentityMatch } from "../lib/roster";
import type { Exam, GradingResult, SchoolClass, Submission, WorkspaceData } from "../lib/types";
import { totalExamScore } from "../lib/utils";

const argv = process.argv.slice(2);
const flag = (name: string, fallback = "") => {
  const index = argv.indexOf(`--${name}`);
  return index < 0 ? fallback : argv[index + 1] ?? fallback;
};
const BASE = (flag("base", process.env.BASE || "http://127.0.0.1:3000")).replace(/\/$/, "");
const QUESTION_PDF_RAW = flag("questions");
const QUESTION_PDF = QUESTION_PDF_RAW ? path.resolve(QUESTION_PDF_RAW) : "";
const ANSWER_KEY_RAW = flag("answer-key");
const ANSWER_KEY = ANSWER_KEY_RAW ? path.resolve(ANSWER_KEY_RAW) : "";
const KEY_ONLY_MODE = Boolean(ANSWER_KEY);
const STUDENT_SHEET = path.resolve(flag("sheet"));
const EXPECTED_QUESTION = flag("expect-question");
const ANSWER = flag("answer", "پاسخ تأییدشدهٔ معلم");
const STANDIN_KEY_ANSWER = "پاسخ کلید نمونهٔ ثابت";
const USER = flag("user", process.env.SHOT_USER || "teacher");
const PASSWORD = flag("password", process.env.SHOT_PASSWORD || "123456789");
const POLL_INTERVAL_MS = Number(flag("poll-ms", "250"));
const POLL_ATTEMPTS = Number(flag("poll-attempts", "180"));

const TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

type ApiResult<T = Record<string, unknown>> = { response: Response; body: T };
type JobSnapshot = {
  jobId?: string;
  status?: string;
  step?: string;
  error?: string;
  questions?: Exam["questions"];
  warnings?: string[];
  result?: GradingResult;
};

let cookie = "";

async function api<T = Record<string, unknown>>(route: string, init: RequestInit = {}): Promise<ApiResult<T>> {
  const response = await fetch(`${BASE}${route}`, {
    ...init,
    headers: {
      ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...(init.headers || {}),
    },
  });
  let body: T;
  try {
    body = await response.json() as T;
  } catch {
    body = {} as T;
  }
  return { response, body };
}

async function saveWorkspace(data: WorkspaceData, expectedRevision: number): Promise<number> {
  const { response, body } = await api<{ revision?: number; error?: string }>("/api/workspace", {
    method: "POST",
    body: JSON.stringify({ data, expectedRevision }),
  });
  assert.equal(response.status, 200, `workspace save failed (${response.status}): ${body.error || "no detail"}`);
  assert.ok(Number.isInteger(body.revision), "workspace save did not return a revision");
  return body.revision!;
}

async function upload(filePath: string, storedId: string, type: string): Promise<void> {
  const form = new FormData();
  form.set("id", storedId);
  form.set("file", new Blob([fs.readFileSync(filePath)], { type }), path.basename(filePath));
  const { response, body } = await api<{ ok?: boolean; error?: string }>("/api/files", { method: "POST", body: form });
  assert.equal(response.status, 201, `upload failed (${response.status}): ${body.error || "no detail"}`);
  assert.equal(body.ok, true, "upload route did not confirm storage");
}

async function waitForJob(jobId: string, label: string): Promise<JobSnapshot> {
  let last: JobSnapshot = {};
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    const { response, body } = await api<JobSnapshot>(`/api/grading/import/${encodeURIComponent(jobId)}`);
    assert.equal(response.status, 200, `${label} poll failed (${response.status}): ${body.error || "no detail"}`);
    last = body;
    if (last.status && last.status !== "working") return last;
  }
  throw new Error(`${label} job timed out after ${POLL_ATTEMPTS * POLL_INTERVAL_MS} ms; last step: ${last.step || "unknown"}`);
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
    files: submission.files.map(({ storedId, name, type }) => ({ storedId, name, type })),
  };
}

function freshId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

async function main() {
  assert.ok(KEY_ONLY_MODE ? fs.existsSync(ANSWER_KEY) : QUESTION_PDF && fs.existsSync(QUESTION_PDF), KEY_ONLY_MODE ? "--answer-key <key-image|pdf> must exist" : "--questions <digital-exam.pdf> is required and must exist");
  assert.ok(STUDENT_SHEET && fs.existsSync(STUDENT_SHEET), "--sheet <student.jpg|png|webp|pdf> is required and must exist");
  const questionType = QUESTION_PDF ? TYPES[path.extname(QUESTION_PDF).toLowerCase()] : "";
  const answerKeyType = ANSWER_KEY ? TYPES[path.extname(ANSWER_KEY).toLowerCase()] : "";
  const sheetType = TYPES[path.extname(STUDENT_SHEET).toLowerCase()];
  if (KEY_ONLY_MODE) {
    assert.ok(answerKeyType, `unsupported answer-key file type: ${path.extname(ANSWER_KEY)}`);
    assert.ok(!QUESTION_PDF, "use either --questions or --answer-key, not both, so the tested import path is unambiguous");
  } else {
    assert.equal(questionType, "application/pdf", "--questions must be a PDF with a usable text layer for this import-standin run");
  }
  assert.ok(sheetType, `unsupported student file type: ${path.extname(STUDENT_SHEET)}`);

  // 1. Sign in through the same auth endpoint used by the application.
  const login = await api<{ error?: string }>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: USER, password: PASSWORD }),
  });
  const setCookie = login.response.headers.get("set-cookie") || "";
  cookie = setCookie.split(/,(?=[^;]+=)/).map((part) => part.split(";")[0].trim()).filter(Boolean).join("; ");
  assert.ok(login.response.ok && cookie, `login failed (${login.response.status}): ${login.body.error || "session cookie missing"}`);
  console.log(`1. signed in as ${USER}`);

  // 2. Make an isolated class, roster row and exam in the account's real workspace store.
  const loaded = await api<{ data: WorkspaceData | null; revision: number; error?: string }>("/api/workspace");
  assert.equal(loaded.response.status, 200, `workspace read failed (${loaded.response.status})`);
  const original = loaded.body.data;
  const now = new Date().toISOString();
  const classId = freshId("class-e2e");
  const studentId = freshId("student-e2e");
  const examId = freshId("exam-e2e");
  const submissionId = freshId("submission-e2e");
  const teacherAuthoredQuestions: Exam["questions"] = KEY_ONLY_MODE ? [{
    id: freshId("question-e2e"),
    number: 1,
    type: "short_answer",
    prompt: "چهار به‌علاوهٔ چهار چند می‌شود؟",
    maxScore: 2,
    answer: "",
    options: [],
    acceptedAnswers: [],
    partialCredit: false,
    errorCarriedForward: false,
    rubric: [],
  }] : [];
  const schoolClass: SchoolClass = {
    id: classId,
    name: "گروه الف",
    grade: "آزمایشی",
    subject: "آزمون سراسری مسیر",
    academicYear: "۱۴۰۵–۱۴۰۶",
    students: [{ id: studentId, name: "دانش‌آموز نمونه", code: "۹۱۲۰", active: true }],
    createdAt: now,
    updatedAt: now,
  };
  const exam: Exam = {
    id: examId,
    title: "آزمون سرتاسری فایل تا کارنامه",
    subject: schoolClass.subject,
    classId,
    className: schoolClass.name,
    date: now.slice(0, 10),
    passScore: 1,
    duration: 30,
    status: "draft",
    questions: teacherAuthoredQuestions,
    settings: { gradingMode: "balanced", reviewThreshold: 0.75, anonymize: false, requireApproval: true, instructions: "" },
    submissions: [],
    createdAt: now,
    updatedAt: now,
  };
  const workspace: WorkspaceData = {
    exams: [...(original?.exams || []), exam],
    classes: [...(original?.classes || []), schoolClass],
    settings: original?.settings || {
      provider: "kaya",
      model: "nomreh-standin",
      gradingMode: "balanced",
      reviewThreshold: 0.75,
      anonymize: false,
      requireApproval: true,
    },
  };
  let revision = await saveWorkspace(workspace, loaded.body.revision);
  console.log(`2. saved exam ${examId} and one student to the workspace`);

  // 3. Import either one combined exam PDF, or only a separate answer key over existing teacher-authored questions.
  let imported: JobSnapshot;
  if (KEY_ONLY_MODE) {
    const existingQuestions = structuredClone(teacherAuthoredQuestions);
    const keyStoredId = freshId("answer-key");
    await upload(ANSWER_KEY, keyStoredId, answerKeyType);
    exam.questionSources = [{
      id: keyStoredId,
      storedId: keyStoredId,
      name: path.basename(ANSWER_KEY),
      type: answerKeyType,
      size: fs.statSync(ANSWER_KEY).size,
      kind: "answers",
    }];
    exam.questionsNeedReview = true;
    revision = await saveWorkspace(workspace, revision);
    const importStart = await api<JobSnapshot>("/api/grading/import", {
      method: "POST",
      body: JSON.stringify({ examId, mode: "answer-key-only", sources: [{ storedId: keyStoredId, kind: "answers" }] }),
    });
    assert.equal(importStart.response.status, 202, `separate answer-key read did not start (${importStart.response.status}): ${importStart.body.error || "no detail"}`);
    assert.ok(importStart.body.jobId, "separate answer-key import returned no job id");
    imported = await waitForJob(importStart.body.jobId!, "separate answer-key import");
    assert.equal(imported.status, "done", `separate answer-key import failed: ${imported.error || imported.step || "no detail"}`);
    assert.equal(imported.questions?.length, existingQuestions.length, "key-only import changed the number of existing questions");
    for (const [index, before] of existingQuestions.entries()) {
      const after: Exam["questions"][number] = imported.questions![index];
      assert.equal(after.prompt, before.prompt, "key-only import changed a teacher-authored question");
      assert.equal(after.maxScore, before.maxScore, "key-only import changed the teacher-authored mark");
      assert.equal(after.answer, STANDIN_KEY_ANSWER, "the separate key was not attached to the matching existing question");
    }
    assert.ok(imported.warnings?.some((warning) => warning.includes("تصویر را نمی‌خواند")), "key-only stand-in did not disclose that it returns a fixed answer instead of reading the key image");
    console.log(`3. uploaded only the separate key: ${imported.questions!.length} existing question(s) kept, answer key merged`);
    if (imported.warnings?.length) console.log(`   importer warning: ${imported.warnings[0]}`);
  } else {
    const questionStoredId = freshId("source");
    await upload(QUESTION_PDF, questionStoredId, questionType);
    exam.questionSources = [{
      id: questionStoredId,
      storedId: questionStoredId,
      name: path.basename(QUESTION_PDF),
      type: questionType,
      size: fs.statSync(QUESTION_PDF).size,
      kind: "combined",
    }];
    revision = await saveWorkspace(workspace, revision);
    const importStart = await api<JobSnapshot>("/api/grading/import", {
      method: "POST",
      body: JSON.stringify({ examId, mode: "questions-and-key", sources: [{ storedId: questionStoredId, kind: "combined" }] }),
    });
    assert.equal(importStart.response.status, 202, `question import did not start (${importStart.response.status}): ${importStart.body.error || "no detail"}`);
    assert.ok(importStart.body.jobId, "question import returned no job id");
    imported = await waitForJob(importStart.body.jobId!, "question import");
    assert.equal(imported.status, "done", `question import failed: ${imported.error || imported.step || "no detail"}`);
    assert.ok(imported.questions?.length, "the imported PDF produced no usable questions");
    assert.ok(
      imported.warnings?.some((warning) => warning.includes("متن خودِ PDF")),
      "the import stand-in did not receive the PDF's extracted text layer",
    );
    if (EXPECTED_QUESTION) {
      assert.ok(
        imported.questions!.some((question) => question.prompt.includes(EXPECTED_QUESTION)),
        `the imported draft did not contain the expected source text: ${EXPECTED_QUESTION}`,
      );
    }
    console.log(`3. uploaded and read PDF: ${imported.questions!.length} question(s) extracted from the text layer`);
    if (imported.warnings?.length) console.log(`   importer warning: ${imported.warnings[0]}`);
  }

  // 4. Mirror the wizard: persist the imported draft as requiring a teacher check. The server must
  // refuse grading until the teacher confirms it; the stand-in's empty answer is filled here as that
  // explicit human step, not presented as something the model read.
  const approvedQuestions = imported.questions!.map((question, index) => ({
    ...question,
    maxScore: Number(question.maxScore) > 0 ? question.maxScore : 1,
    answer: String(question.answer || "").trim() || ANSWER,
    options: question.options || [],
    acceptedAnswers: question.acceptedAnswers || [],
    partialCredit: question.partialCredit ?? false,
    errorCarriedForward: question.errorCarriedForward ?? false,
    rubric: question.rubric || [],
    number: question.number || index + 1,
  }));
  exam.questions = imported.questions!;
  exam.questionsImported = true;
  exam.questionsNeedReview = true;
  exam.questionImportWarnings = imported.warnings || [];
  exam.status = "draft";
  revision = await saveWorkspace(workspace, revision);

  const sheetStoredId = freshId("sheet");
  await upload(STUDENT_SHEET, sheetStoredId, sheetType);
  const file = {
    id: sheetStoredId,
    name: path.basename(STUDENT_SHEET),
    type: sheetType,
    size: fs.statSync(STUDENT_SHEET).size,
    storedId: sheetStoredId,
  };
  const submission: Submission = {
    id: submissionId,
    studentId,
    studentName: schoolClass.students[0].name,
    studentCode: schoolClass.students[0].code,
    identityStatus: "matched",
    identitySource: "roster",
    files: [file],
    status: "uploaded",
    audit: [{ id: freshId("audit"), at: new Date().toISOString(), actor: "teacher", action: "بارگذاری برگه برای آزمون سراسری", details: path.basename(STUDENT_SHEET) }],
  };
  exam.submissions = [submission];
  revision = await saveWorkspace(workspace, revision);

  const refused = await api<{ error?: string }>("/api/grade", {
    method: "POST",
    body: JSON.stringify(gradePayload({ ...exam, questions: approvedQuestions }, submission)),
  });
  assert.equal(refused.response.status, 409, `grading should be blocked until question confirmation, got ${refused.response.status}`);
  assert.match(refused.body.error || "", /تأیید نشده/);
  console.log(KEY_ONLY_MODE
    ? "4. confirmed the product blocks grading until the separately imported key is reviewed"
    : "4. confirmed the product blocks grading until the imported questions/key are reviewed");

  exam.questions = approvedQuestions;
  exam.questionsNeedReview = false;
  exam.questionsImported = true;
  exam.status = "ready";
  revision = await saveWorkspace(workspace, revision);

  // 5. Grade the uploaded image/PDF through the real route and its normal job poller.
  const gradeStart = await api<JobSnapshot>("/api/grade", {
    method: "POST",
    body: JSON.stringify(gradePayload(exam, submission)),
  });
  assert.ok([200, 202].includes(gradeStart.response.status), `grading did not start (${gradeStart.response.status}): ${gradeStart.body.error || "no detail"}`);
  assert.ok(gradeStart.body.jobId, "grading returned no job id");
  const graded = await waitForJob(gradeStart.body.jobId!, "grading");
  assert.equal(graded.status, "done", `grading failed: ${graded.error || graded.step || "no detail"}`);
  assert.ok(graded.result, "grading job returned no result");
  assert.ok(Number.isFinite(graded.result!.totalScore), "grading result has no finite total score");
  assert.equal(graded.result!.questions.length, exam.questions.length, "the model result did not cover the imported questions");
  assert.ok(
    !graded.result!.flags.some((flag) => flag.id === "flag_standin"),
    "the grading stand-in received no image parts from the uploaded student sheet",
  );
  console.log(`5. student ${path.extname(STUDENT_SHEET).slice(1).toUpperCase()} reached the grading route: ${graded.result!.totalScore}/${graded.result!.maxScore}`);

  // 6. The browser's review UI applies its real roster matcher to the returned result, then its
  // AppContext autosave writes the updated submission. Do the same patch through /api/workspace.
  const matched = applyIdentityMatch(submission, graded.result!, schoolClass);
  assert.equal(matched.studentId, studentId, "the detected identity did not map to the class roster");
  assert.equal(matched.identityStatus, "matched", "the detected student identity remained ambiguous");
  const savedSubmission: Submission = {
    ...matched,
    audit: [...matched.audit, {
      id: freshId("audit"),
      at: new Date().toISOString(),
      actor: "ai",
      action: "تصحیح سراسری آزمون",
      details: `${graded.result!.model} · ${graded.result!.questions.length} سؤال`,
    }],
  };
  exam.submissions = [savedSubmission];
  exam.status = savedSubmission.status === "needs_review" || savedSubmission.status === "graded" ? "review" : "ready";
  revision = await saveWorkspace(workspace, revision);

  // 7. A fresh GET is the persistence boundary used on page load. The reports/gradebook screens
  // derive their rows from this stored Exam → Submission → Result and Class → Student relationship.
  const reloaded = await api<{ data: WorkspaceData | null; revision: number; error?: string }>("/api/workspace");
  assert.equal(reloaded.response.status, 200, `workspace reload failed (${reloaded.response.status})`);
  const persistedExam = reloaded.body.data?.exams.find((item) => item.id === examId);
  const persistedClass = reloaded.body.data?.classes.find((item) => item.id === classId);
  const persistedSubmission = persistedExam?.submissions.find((item) => item.id === submissionId);
  assert.ok(persistedExam && persistedClass && persistedSubmission?.result, "the saved report row was missing after a fresh workspace read");
  assert.equal(persistedSubmission.studentId, studentId, "the stored result is not attached to the detected student");
  assert.equal(persistedSubmission.result!.questions.length, persistedExam.questions.length);
  assert.ok(Number.isFinite(persistedSubmission.result!.percentage), "the report percentage was not persisted");
  assert.equal(totalExamScore(persistedExam), persistedSubmission.result!.maxScore, "report total and saved result total disagree");

  const reportEligible = persistedExam.submissions.filter((item) => item.result);
  const gradebookStudent = persistedClass.students.find((item) => item.id === persistedSubmission.studentId);
  assert.equal(reportEligible.length, 1, "the exam is not eligible for the reports dashboard");
  assert.equal(gradebookStudent?.name, persistedSubmission.studentName, "the class gradebook cannot find this student's saved result");
  console.log(`6. persisted + report-ready: ${gradebookStudent.name} · ${persistedSubmission.result!.totalScore}/${persistedSubmission.result!.maxScore} · ${persistedSubmission.result!.percentage}% · ${persistedSubmission.status}`);
  console.log("   Full platform path passed. Local stand-ins validate wiring only; they do not prove live model accuracy.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
