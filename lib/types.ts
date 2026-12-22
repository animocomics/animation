export type ProviderId =
  | "openai"
  | "gemini"
  | "deepseek"
  | "zai"
  | "minimax"
  | "inkling"
  | "mistral"
  | "kaya"
  | "gapgpt"
  | "openrouter"
  /** TokenRouter (tokenrouter.com): one OpenAI-compatible key for free and paid models. */
  | "tokenrouter";
export type UserRole = "admin" | "teacher" | "knowledge";

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  active: boolean;
  createdAt?: string;
  lastLoginAt?: string;
}

export interface Student {
  id: string;
  name: string;
  code: string;
  externalRef?: string;
  active: boolean;
}

export interface SchoolClass {
  id: string;
  name: string;
  grade: string;
  subject: string;
  academicYear: string;
  students: Student[];
  createdAt: string;
  updatedAt: string;
}

export interface ProviderPublicStatus {
  configured: boolean;
  provider: ProviderId;
  model: string;
  providerLabel: string;
  keyHint?: string;
  updatedAt?: string;
}

export type QuestionType =
  | "multiple_choice"
  | "multiple_response"
  | "true_false"
  | "fill_blank"
  | "short_answer"
  | "essay"
  | "math"
  | "diagram"
  | "matching"
  | "ordering";

export type SubmissionStatus =
  | "uploaded"
  | "processing"
  | "graded"
  | "needs_review"
  | "approved"
  | "error";

export type FlagSeverity = "info" | "warning" | "critical";

export interface RubricCriterion {
  id: string;
  label: string;
  description: string;
  points: number;
}

export interface Question {
  id: string;
  number: number;
  type: QuestionType;
  prompt: string;
  /** True when a key-only workflow created this row without the original question statement. */
  promptUnavailable?: boolean;
  /** The imported key is incomplete, ambiguous, or lacks evidence needed for automatic grading. */
  answerKeyNeedsReview?: boolean;
  /** A key-only open response needs an explicit rubric before automatic scoring is permitted. */
  answerKeyRequiresRubric?: boolean;
  /** Short source-specific explanation shown to the teacher and carried into the grading audit. */
  answerKeyReviewNote?: string;
  /** Zero is the import-draft sentinel for a score not shown on the source; grading requires a teacher-assigned positive score. */
  maxScore: number;
  answer: string;
  options: string[];
  acceptedAnswers: string[];
  partialCredit: boolean;
  errorCarriedForward: boolean;
  rubric: RubricCriterion[];
}

export interface ExamSettings {
  gradingMode: "fast" | "balanced" | "precise";
  reviewThreshold: number;
  anonymize: boolean;
  requireApproval: boolean;
  instructions: string;
}

export interface FileMeta {
  id: string;
  name: string;
  type: string;
  size: number;
  storedId: string;
}

export type QuestionSourceKind = "questions" | "answers" | "combined";

export interface QuestionSourceFile extends FileMeta {
  kind: QuestionSourceKind;
}

/** Faithful source transcription retained alongside any question rows built from a numbered key. */
export interface AnswerKeyDraftEntry {
  questionNumber: number;
  answer: string;
  selectedOptions: number[];
  /** Null means the source did not visibly print a score for this row. */
  maxScore: number | null;
  /** Explicit per-part scores from the key; optional so old saved drafts remain readable. */
  rubric?: Array<{ label: string; description: string; points: number }>;
  complete: boolean;
  issues: string[];
}

export interface AnswerKeyDraft {
  answers: AnswerKeyDraftEntry[];
  warnings: string[];
  sourceNames: string[];
  importedAt: string;
}

export interface CriterionResult {
  criterionId: string;
  score: number;
  maxScore: number;
  note: string;
}

export interface QuestionResult {
  questionId: string;
  transcript: string;
  extractedAnswer: string;
  score: number;
  maxScore: number;
  confidence: number;
  needsReview: boolean;
  rationale: string;
  evidence: {
    /** Source file index (1-based), when known from the attachment manifest. */
    fileIndex?: number | null;
    /** Page number within that source file, never the attachment/crop number. */
    page: number | null;
    excerpt: string;
  };
  criteria: CriterionResult[];
  flags: string[];
  teacherEdited?: boolean;
  originalAiScore?: number;
  teacherNote?: string;
}

export interface ReviewFlag {
  id: string;
  type:
    | "illegible"
    | "low_confidence"
    | "low_quality"
    | "missing_answer"
    | "missing_page"
    | "ambiguous"
    | "multiple_answers"
    | "rubric_mismatch"
    | "grade_boundary"
    | "provider_error"
    | "other";
  severity: FlagSeverity;
  message: string;
  questionId?: string;
  page?: number;
}

export interface GradingResult {
  totalScore: number;
  maxScore: number;
  percentage: number;
  overallConfidence: number;
  detectedStudentName: string;
  detectedStudentCode: string;
  detectedClassName: string;
  detectedSchoolName: string;
  detectedTeacherName: string;
  detectedExamTitle: string;
  detectedSubject: string;
  detectedExamDate: string;
  identityConfidence: number;
  summary: string;
  strengths: string[];
  improvements: string[];
  questions: QuestionResult[];
  flags: ReviewFlag[];
  provider: ProviderId;
  model: string;
  /** Model used for the second opinion, when it differs from the primary model. */
  verificationModel?: string;
  gradedAt: string;
  verification: "not_requested" | "verified" | "corrected" | "failed";
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  teacherFeedback?: string;
  approvedAt?: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  actor: "ai" | "teacher" | "system";
  action: string;
  details: string;
}

export interface Submission {
  id: string;
  studentId?: string;
  studentName: string;
  studentCode: string;
  identityStatus?: "matched" | "ambiguous" | "unmatched" | "manual" | "missing";
  identityMessage?: string;
  files: FileMeta[];
  identitySource?: "manual" | "filename" | "pending" | "roster" | "ai" | "demo";
  detectedClassName?: string;
  status: SubmissionStatus;
  result?: GradingResult;
  error?: string;
  audit: AuditEntry[];
}

export interface Exam {
  id: string;
  title: string;
  code?: string;
  subject: string;
  classId?: string;
  className: string;
  date: string;
  passScore: number;
  duration: number;
  status: "draft" | "ready" | "grading" | "review" | "completed";
  questions: Question[];
  questionSources?: QuestionSourceFile[];
  /** Imported questions stay blocked until the teacher explicitly confirms them. */
  questionsNeedReview?: boolean;
  questionsImported?: boolean;
  questionImportWarnings?: string[];
  /** Faithful answer-key transcription retained when numbered questions are first created from the key. */
  answerKeyDraft?: AnswerKeyDraft;
  settings: ExamSettings;
  submissions: Submission[];
  createdAt: string;
  updatedAt: string;
  isDemo?: boolean;
}

export interface WorkspaceSettings {
  provider: ProviderId;
  model: string;
  gradingMode: "fast" | "balanced" | "precise";
  reviewThreshold: number;
  anonymize: boolean;
  requireApproval: boolean;
}

export interface ToastMessage {
  id: string;
  title: string;
  description?: string;
  variant: "success" | "error" | "info";
}

export interface WorkspaceData {
  exams: Exam[];
  classes: SchoolClass[];
  settings: WorkspaceSettings;
}

export interface GradeApiRequest {
  examId: string;
  submissionId?: string;
  exam: {
    title: string;
    subject: string;
    passScore: number;
    settings: ExamSettings;
    questions: Question[];
  };
  student: {
    name: string;
    code: string;
  };
  files: Array<{
    name: string;
    type: string;
    data: string;
  }>;
}

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  multiple_choice: "تستی تک‌پاسخی",
  multiple_response: "چندپاسخی",
  true_false: "درست / غلط",
  fill_blank: "جای‌خالی",
  short_answer: "پاسخ کوتاه",
  essay: "تشریحی",
  math: "محاسباتی",
  diagram: "شکل و نمودار",
  matching: "جورکردن",
  ordering: "ترتیب‌دهی",
};

export const FLAG_LABELS: Record<ReviewFlag["type"], string> = {
  illegible: "دست‌خط ناخوانا",
  low_confidence: "اعتماد پایین",
  low_quality: "کیفیت پایین تصویر",
  missing_answer: "پاسخ دیده نشد",
  missing_page: "احتمال صفحهٔ مفقود",
  ambiguous: "پاسخ مبهم",
  multiple_answers: "چند پاسخ / خط‌خورده",
  rubric_mismatch: "خارج از بارم",
  grade_boundary: "نزدیک مرز قبولی",
  provider_error: "خطای سرویس",
  other: "نیازمند بررسی",
};
