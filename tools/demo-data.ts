/**
 * Fills a Nomreh data directory with sample classroom data, so the admin panel and the teacher
 * workspace can be photographed with realistic content instead of empty states.
 *
 * Everything goes through the application's own storage layer (`saveWorkspace`, `getDb`), so the
 * screenshots show what the product actually renders — no mock markup, no invented API.
 *
 * Run against a throwaway data directory:
 *   NOMREH_DATA_DIR=/tmp/nomreh-shots NOMREH_SECRET_KEY=shots-key npx tsx tools/demo-data.ts
 *
 * It refuses to run when NOMREH_DATA_DIR is unset or points inside the repository, so it cannot be
 * pointed at a real installation by accident.
 */
import path from "node:path";
import { getDb } from "../lib/server/db";
import { encryptSecret } from "../lib/server/secret-crypto";
import { saveWorkspace } from "../lib/server/workspace-store";
import type { Exam, Question, SchoolClass, Student, Submission, WorkspaceData } from "../lib/types";

const dataDir = process.env.NOMREH_DATA_DIR || "";
if (!dataDir || !path.isAbsolute(dataDir)) throw new Error("NOMREH_DATA_DIR must be an absolute path.");
const repoRoot = path.resolve(__dirname, "..");
if (path.resolve(dataDir).startsWith(repoRoot)) throw new Error("Refusing to write sample data inside the repository.");

const at = (daysAgo: number, hour = 9) => {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hour, 0, 0, 0);
  return date.toISOString();
};

const students = (names: [string, string][]): Student[] =>
  names.map(([name, code], index) => ({ id: `stu-${code}`, name, code, active: true, externalRef: String(index + 1) }));

/* Three classes, each plausible for an Iranian secondary school. */
const classes: SchoolClass[] = [
  {
    id: "cls-10a",
    name: "دهم ریاضی ۱",
    grade: "دهم",
    subject: "ریاضی ۱",
    academicYear: "۱۴۰۵–۱۴۰۶",
    students: students([
      ["سارا محمدی", "4011201"],
      ["امیرحسین کریمی", "4011202"],
      ["نگار رستمی", "4011203"],
      ["محمدرضا احمدی", "4011204"],
      ["الهام صادقی", "4011205"],
      ["پویا نصیری", "4011206"],
      ["فاطمه موسوی", "4011207"],
      ["کیان شریفی", "4011208"],
      ["مریم اکبری", "4011209"],
      ["سینا رحیمی", "4011210"],
    ]),
    createdAt: at(60),
    updatedAt: at(12),
  },
  {
    id: "cls-11b",
    name: "یازدهم تجربی ۲",
    grade: "یازدهم",
    subject: "زیست‌شناسی ۲",
    academicYear: "۱۴۰۵–۱۴۰۶",
    students: students([
      ["آیدا حسینی", "4021101"],
      ["بهنام قاسمی", "4021102"],
      ["ریحانه پاکدل", "4021103"],
      ["علی زمانی", "4021104"],
      ["شقایق نوروزی", "4021105"],
      ["مهدی فرهادی", "4021106"],
    ]),
    createdAt: at(48),
    updatedAt: at(9),
  },
  {
    id: "cls-12a",
    name: "دوازدهم انسانی ۱",
    grade: "دوازدهم",
    subject: "ادبیات فارسی ۳",
    academicYear: "۱۴۰۵–۱۴۰۶",
    students: students([
      ["زهرا بیات", "4031201"],
      ["حسین مقدم", "4031202"],
      ["پریسا کاظمی", "4031203"],
      ["رضا توکلی", "4031204"],
      ["مینا شفیعی", "4031205"],
    ]),
    createdAt: at(40),
    updatedAt: at(20),
  },
];

const rubric = (id: string, label: string, description: string, points: number) => ({ id, label, description, points });

const questions: Question[] = [
  {
    id: "q1",
    number: 1,
    type: "multiple_choice",
    prompt: "اگر تابع f(x) = 2x − 3 باشد، مقدار f(5) کدام است؟",
    maxScore: 2,
    answer: "۷",
    options: ["۳", "۵", "۷", "۱۰"],
    acceptedAnswers: ["۷", "7"],
    partialCredit: false,
    errorCarriedForward: false,
    rubric: [rubric("q1-r1", "پاسخ درست", "انتخاب گزینهٔ ۷", 2)],
  },
  {
    id: "q2",
    number: 2,
    type: "math",
    prompt: "معادلهٔ ۳x + ۷ = ۲۲ را حل کنید و مراحل را بنویسید.",
    maxScore: 3,
    answer: "x = ۵",
    options: [],
    acceptedAnswers: ["5", "۵"],
    partialCredit: true,
    errorCarriedForward: true,
    rubric: [
      rubric("q2-r1", "انتقال جملهٔ ثابت", "کسر ۷ از دو طرف معادله", 1),
      rubric("q2-r2", "تقسیم بر ضریب", "تقسیم دو طرف بر ۳", 2),
    ],
  },
  {
    id: "q3",
    number: 3,
    type: "short_answer",
    prompt: "دامنهٔ تعریف تابع f(x) = √(x − ۴) را بنویسید.",
    maxScore: 2,
    answer: "x ≥ ۴",
    options: [],
    acceptedAnswers: ["x≥4", "x ≥ ۴", "[4,∞)"],
    partialCredit: false,
    errorCarriedForward: false,
    rubric: [rubric("q3-r1", "شرط زیر رادیکال", "نامنفی بودن عبارت زیر رادیکال", 2)],
  },
  {
    id: "q4",
    number: 4,
    type: "essay",
    prompt: "تفاوت تابع یک‌به‌یک و تابع پوشا را با یک مثال توضیح دهید.",
    maxScore: 3,
    answer: "توضیح مفهومی همراه با مثال درست",
    options: [],
    acceptedAnswers: [],
    partialCredit: true,
    errorCarriedForward: false,
    rubric: [
      rubric("q4-r1", "تعریف یک‌به‌یک", "نبود دو ورودی با خروجی یکسان", 1),
      rubric("q4-r2", "تعریف پوشا", "پوشش کامل برد", 1),
      rubric("q4-r3", "مثال درست", "مثال سازگار با تعریف‌ها", 1),
    ],
  },
];

const resultFor = (name: string, code: string, scores: number[], confidence: number, overrides: Partial<Exam["submissions"][number]["result"]> = {}) => {
  const total = scores.reduce((sum, value) => sum + value, 0);
  return {
    totalScore: total,
    maxScore: 10,
    percentage: Math.round((total / 10) * 1000) / 10,
    overallConfidence: confidence,
    detectedStudentName: name,
    detectedStudentCode: code,
    detectedClassName: "دهم ریاضی ۱",
    detectedSchoolName: "دبیرستان نمونه",
    detectedTeacherName: "خانم رضایی",
    detectedExamTitle: "آزمون میان‌ترم ریاضی ۱",
    detectedSubject: "ریاضی ۱",
    detectedExamDate: "۱۴۰۵/۰۸/۱۴",
    identityConfidence: 0.95,
    summary: "پاسخ‌ها با معیارهای آزمون تطبیق داده شد؛ محاسبات در سؤال ۲ تا مرحلهٔ پایانی درست پیش رفته است.",
    strengths: ["نوشتن مراحل حل در سؤال محاسباتی", "پاسخ درست تستی"],
    improvements: ["دقت در علامت‌گذاری دامنه", "کامل‌کردن مثال در سؤال تشریحی"],
    questions: questions.map((question, index) => ({
      questionId: question.id,
      transcript: ["f(5)=7", "3x=15 → x=5", "x≥4", "یک‌به‌یک: هر ورودی یک خروجی؛ پوشا: برد کامل است."][index],
      extractedAnswer: ["۷", "x = ۵", "x ≥ ۴", "توضیح با مثال"][index],
      score: scores[index],
      maxScore: question.maxScore,
      confidence: confidence,
      needsReview: scores[index] < question.maxScore,
      rationale: ["گزینهٔ درست انتخاب شده است.", "مراحل انتقال و تقسیم هر دو نوشته شده است.", "شرط زیر رادیکال درست نوشته شده است.", "تعریف‌ها آمده، مثال کوتاه است."][index],
      evidence: { page: 1, excerpt: ["۷", "3x + 7 = 22 → 3x = 15 → x = 5", "x − 4 ≥ 0 ⇒ x ≥ 4", "تابع یک‌به‌یک…"][index] },
      criteria: question.rubric.map((criterion) => ({
        criterionId: criterion.id,
        score: Math.min(criterion.points, scores[index]),
        maxScore: criterion.points,
        note: "بر اساس متن پاسخ.",
      })),
      flags: [],
    })),
    flags: [],
    provider: "gemini" as const,
    model: "gemini-3.8-flash",
    gradedAt: at(6, 11),
    verification: "not_requested" as const,
    usage: { inputTokens: 4210, outputTokens: 780 },
    ...overrides,
  };
};

const submission = (
  student: Student,
  status: Submission["status"],
  scores: number[],
  confidence: number,
  extra: Partial<Submission> = {},
): Submission => ({
  id: `sub-${student.code}`,
  studentId: student.id,
  studentName: student.name,
  studentCode: student.code,
  identityStatus: "matched",
  identitySource: "roster",
  identityMessage: "از فهرست کلاس تطبیق داده شد.",
  files: [{ id: `file-${student.code}`, name: `برگه-${student.code}.jpg`, type: "image/jpeg", size: 842_113, storedId: `stored-${student.code}` }],
  status,
  result: resultFor(student.name, student.code, scores, confidence),
  audit: [
    { id: `audit-${student.code}-1`, at: at(6, 11), actor: "ai", action: "تصحیح پیش‌نویس", details: "نمرهٔ پیشنهادی برای چهار سؤال ثبت شد." },
  ],
  ...extra,
});

const classTen = classes[0];
const exams: Exam[] = [
  {
    id: "exam-mid-10a",
    title: "آزمون میان‌ترم ریاضی ۱",
    code: "MTH-10A-01",
    subject: "ریاضی ۱",
    classId: classTen.id,
    className: classTen.name,
    date: at(7),
    passScore: 10,
    duration: 90,
    status: "review",
    questions,
    settings: { gradingMode: "precise", reviewThreshold: 0.8, anonymize: false, requireApproval: true, instructions: "" },
    submissions: [
      submission(classTen.students[0], "graded", [2, 3, 2, 3], 0.94),
      submission(classTen.students[1], "graded", [2, 3, 2, 2], 0.91),
      submission(classTen.students[2], "needs_review", [2, 2, 1, 2], 0.72, {
        identityStatus: "ambiguous",
        identityMessage: "دو دانش‌آموز با نام مشابه در کلاس هستند؛ انتساب نیازمند تأیید معلم است.",
        result: resultFor(classTen.students[2].name, classTen.students[2].code, [2, 2, 1, 2], 0.72, {
          identityConfidence: 0.61,
          flags: [
            { id: "flag-1", type: "ambiguous", severity: "warning", message: "نام روی برگه با دو دانش‌آموز کلاس هم‌خوانی دارد.", questionId: undefined, page: 1 },
            { id: "flag-2", type: "low_confidence", severity: "warning", message: "اعتماد پاسخ سؤال ۳ کمتر از آستانهٔ ارجاع است.", questionId: "q3", page: 1 },
          ],
        }),
      }),
      submission(classTen.students[3], "graded", [2, 1, 2, 1], 0.86),
      submission(classTen.students[4], "graded", [2, 3, 2, 3], 0.96),
      submission(classTen.students[5], "approved", [2, 3, 2, 2], 0.93, {
        audit: [
          { id: "audit-4011206-1", at: at(6, 11), actor: "ai", action: "تصحیح پیش‌نویس", details: "نمرهٔ پیشنهادی ۹ از ۱۰." },
          { id: "audit-4011206-2", at: at(5, 14), actor: "teacher", action: "تأیید نمره", details: "نمرهٔ نهایی ۹ از ۱۰ پس از بازبینی شاهدها تأیید شد." },
        ],
      }),
      submission(classTen.students[6], "needs_review", [1, 1, 1, 1], 0.58, {
        result: resultFor(classTen.students[6].name, classTen.students[6].code, [1, 1, 1, 1], 0.58, {
          flags: [
            { id: "flag-3", type: "illegible", severity: "critical", message: "دست‌خط در بخش محاسباتی خوانا نیست.", questionId: "q2", page: 2 },
            { id: "flag-4", type: "grade_boundary", severity: "warning", message: "نمرهٔ کل نزدیک حد قبولی است.", questionId: undefined, page: 1 },
          ],
        }),
      }),
      { id: "sub-4011208", studentId: classTen.students[7].id, studentName: classTen.students[7].name, studentCode: classTen.students[7].code, files: [], status: "uploaded", audit: [{ id: "audit-4011208-1", at: at(1, 10), actor: "teacher", action: "بارگذاری برگه", details: "برگه برای تصحیح در صف است." }] },
    ],
    createdAt: at(9),
    updatedAt: at(1),
  },
  {
    id: "exam-quiz-10a",
    title: "کوییز توابع و دامنه",
    code: "MTH-10A-02",
    subject: "ریاضی ۱",
    classId: classTen.id,
    className: classTen.name,
    date: at(21),
    passScore: 8,
    duration: 30,
    status: "completed",
    questions: questions.slice(0, 3),
    settings: { gradingMode: "balanced", reviewThreshold: 0.8, anonymize: false, requireApproval: true, instructions: "" },
    submissions: [
      submission(classTen.students[0], "approved", [2, 3, 2], 0.95),
      submission(classTen.students[1], "approved", [2, 2, 2], 0.9),
      submission(classTen.students[4], "approved", [2, 3, 1], 0.88),
    ],
    createdAt: at(24),
    updatedAt: at(20),
  },
  {
    id: "exam-draft-11b",
    title: "آزمون زیست — فصل ۳",
    code: "BIO-11B-01",
    subject: "زیست‌شناسی ۲",
    classId: classes[1].id,
    className: classes[1].name,
    date: at(-6),
    passScore: 10,
    duration: 60,
    status: "draft",
    questions: [],
    settings: { gradingMode: "balanced", reviewThreshold: 0.8, anonymize: true, requireApproval: true, instructions: "" },
    submissions: [],
    createdAt: at(2),
    updatedAt: at(2),
  },
];

const workspace: WorkspaceData = {
  exams,
  classes,
  settings: { provider: "gemini", model: "gemini-3.8-flash", gradingMode: "precise", reviewThreshold: 0.8, anonymize: false, requireApproval: true },
};

async function main() {
  const db = getDb();
  const teacher = db.prepare("SELECT id, username FROM users WHERE role = 'teacher' ORDER BY username LIMIT 1").get() as { id: string; username: string } | undefined;
  if (!teacher) throw new Error("No teacher account found; start the app once so it seeds its accounts.");
  await saveWorkspace(teacher.id, workspace);

  // A few rows of provider usage, so the admin panel's consumption view is not an empty table.
  const insertJob = db.prepare(`INSERT OR REPLACE INTO ai_jobs (id, user_id, submission_id, provider, model, status, input_tokens, output_tokens, latency_ms, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`);
  for (let index = 0; index < 12; index += 1) {
    insertJob.run(
      `job-${index}`,
      teacher.id,
      `sub-${classTen.students[index % 7].code}`,
      "gemini",
      "gemini-3.8-flash",
      index === 4 ? "error" : "ok",
      3200 + index * 180,
      620 + index * 24,
      7400 + index * 320,
      at(6 - Math.floor(index / 3), 11),
    );
  }

  /*
   * Mark a model connection as saved, so the shell shows the state a configured installation is in
   * ("سرویس متصل است") rather than "سرویس غیرفعال" on every screenshot. The stored value is a
   * placeholder that was never a credential and is not a valid key: nothing in this data directory
   * ever calls a provider, and the encryption key is the throwaway one passed in the environment.
   */
  const sealed = await encryptSecret("sample-workspace-placeholder-not-a-credential", "nomreh-provider-v1");
  db.prepare(`INSERT INTO provider_settings (id, provider, model, encrypted_api_key, key_hint, updated_at)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, model = excluded.model,
      encrypted_api_key = excluded.encrypted_api_key, key_hint = excluded.key_hint, updated_at = excluded.updated_at`)
    .run("gemini", "gemini-3.8-flash", sealed, "sample…key", new Date().toISOString());

  console.log(`sample workspace written for ${teacher.username}: ${exams.length} exams, ${classes.length} classes`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
