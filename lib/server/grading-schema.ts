import { z } from "zod";
import { MAX_FILE_BASE64_LENGTH } from "../file-constraints";

const rubricCriterionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string(),
  points: z.number().nonnegative().max(1000),
});

const questionSchema = z.object({
  id: z.string().min(1),
  number: z.number().int().positive(),
  type: z.enum([
    "multiple_choice", "multiple_response", "true_false", "fill_blank", "short_answer",
    "essay", "math", "diagram", "matching", "ordering",
  ]),
  prompt: z.string().min(1),
  promptUnavailable: z.boolean().optional(),
  answerKeyNeedsReview: z.boolean().optional(),
  answerKeyRequiresRubric: z.boolean().optional(),
  answerKeyReviewNote: z.string().max(2000).optional(),
  maxScore: z.number().positive().max(1000),
  answer: z.string(),
  options: z.array(z.string()).max(30),
  acceptedAnswers: z.array(z.string()).max(50),
  partialCredit: z.boolean(),
  errorCarriedForward: z.boolean(),
  rubric: z.array(rubricCriterionSchema).max(50),
});

const gradeFileSchema = z.object({
  name: z.string().min(1).max(300).optional(),
  type: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]).optional(),
  data: z.string().min(10).max(MAX_FILE_BASE64_LENGTH).optional(),
  storedId: z.string().min(1).max(180).optional(),
}).refine((file) => Boolean(file.storedId || (file.data && file.name && file.type)), {
  message: "فایل باید شناسهٔ ذخیره‌شده یا دادهٔ معتبر داشته باشد.",
});

export const gradeRequestSchema = z.object({
  examId: z.string().min(1).max(200),
  submissionId: z.string().min(1).max(200).optional(),
  exam: z.object({
    title: z.string().min(1).max(300),
    subject: z.string().max(200),
    passScore: z.number().nonnegative().max(10000),
    settings: z.object({
      gradingMode: z.enum(["fast", "balanced", "precise"]),
      reviewThreshold: z.number().min(0).max(1),
      anonymize: z.boolean(),
      requireApproval: z.boolean(),
      instructions: z.string().max(10000),
    }),
    questions: z.array(questionSchema).min(1).max(200),
  }),
  student: z.object({
    name: z.string().max(200),
    code: z.string().max(100),
  }),
  files: z.array(gradeFileSchema).min(1).max(30),
});

const criterionResultSchema = z.object({
  criterionId: z.string(),
  score: z.number(),
  maxScore: z.number().nonnegative(),
  note: z.string(),
});

export const questionResultSchema = z.object({
  questionId: z.string(),
  transcript: z.string(),
  extractedAnswer: z.string(),
  score: z.number(),
  maxScore: z.number().nonnegative(),
  confidence: z.number().min(0).max(1),
  needsReview: z.boolean(),
  rationale: z.string(),
  evidence: z.object({
    fileIndex: z.number().int().positive().nullable().optional(),
    page: z.number().int().positive().nullable(),
    excerpt: z.string(),
  }),
  criteria: z.array(criterionResultSchema),
  flags: z.array(z.string()),
});

const modelFlagSchema = z.object({
  type: z.enum([
    "illegible", "low_confidence", "low_quality", "missing_answer", "missing_page",
    "ambiguous", "multiple_answers", "rubric_mismatch", "grade_boundary", "other",
  ]),
  severity: z.enum(["info", "warning", "critical"]),
  message: z.string(),
  questionId: z.string().nullable().optional().transform((value) => value || undefined),
  page: z.number().int().positive().nullable().optional().transform((value) => value ?? undefined),
});

export const modelResultSchema = z.object({
  detectedStudentName: z.string(),
  detectedStudentCode: z.string().default(""),
  detectedClassName: z.string(),
  detectedSchoolName: z.string().default(""),
  detectedTeacherName: z.string().default(""),
  detectedExamTitle: z.string().default(""),
  detectedSubject: z.string().default(""),
  detectedExamDate: z.string().default(""),
  identityConfidence: z.number().min(0).max(1),
  summary: z.string(),
  strengths: z.array(z.string()),
  improvements: z.array(z.string()),
  overallConfidence: z.number().min(0).max(1),
  questions: z.array(questionResultSchema),
  flags: z.array(modelFlagSchema),
});

export type ModelResult = z.infer<typeof modelResultSchema>;

export const gradingJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["detectedStudentName", "detectedStudentCode", "detectedClassName", "detectedSchoolName", "detectedTeacherName", "detectedExamTitle", "detectedSubject", "detectedExamDate", "identityConfidence", "summary", "strengths", "improvements", "overallConfidence", "questions", "flags"],
  properties: {
    detectedStudentName: { type: "string", description: "Student name only when visibly written in the paper header; otherwise empty. Never infer." },
    detectedStudentCode: { type: "string", description: "Student code only when visibly written in the paper header; otherwise empty. Never infer." },
    detectedClassName: { type: "string", description: "Class or section label only when visibly written; otherwise empty. Never infer." },
    detectedSchoolName: { type: "string", description: "School name only when visibly written in the paper header; otherwise empty. Never infer." },
    detectedTeacherName: { type: "string", description: "Teacher name only when visibly written in the paper header; otherwise empty. Never infer." },
    detectedExamTitle: { type: "string", description: "Exam title only when visibly written in the paper header; otherwise empty. Never infer." },
    detectedSubject: { type: "string", description: "Subject only when visibly written in the paper header; otherwise empty. Never infer." },
    detectedExamDate: { type: "string", description: "Exam date only when visibly written in the paper header; copy it as shown or leave empty. Never infer." },
    identityConfidence: { type: "number", minimum: 0, maximum: 1 },
    summary: { type: "string" },
    strengths: { type: "array", items: { type: "string" } },
    improvements: { type: "array", items: { type: "string" } },
    overallConfidence: { type: "number", minimum: 0, maximum: 1 },
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["questionId", "transcript", "extractedAnswer", "score", "maxScore", "confidence", "needsReview", "rationale", "evidence", "criteria", "flags"],
        properties: {
          questionId: { type: "string" },
          transcript: { type: "string" },
          extractedAnswer: { type: "string" },
          score: { type: "number" },
          maxScore: { type: "number", minimum: 0 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          needsReview: { type: "boolean" },
          rationale: { type: "string" },
          evidence: {
            type: "object",
            additionalProperties: false,
            required: ["fileIndex", "page", "excerpt"],
            properties: {
              fileIndex: { type: ["number", "null"], description: "فایل مبدأ از راهنمای پیوست‌ها، ۱-مبنا؛ نه شماره پیوست یا برش" },
              page: { type: ["number", "null"], description: "شمارهٔ صفحه داخل فایل مبدأ، نه شمارهٔ پیوست یا برش" },
              excerpt: { type: "string" },
            },
          },
          criteria: {
            type: "array",
            description: "برای هر معیار rubric دقیقاً یک مورد با criterionId اصلی؛ هرگز این ریزنمره‌ها را با یک نمرهٔ کل جایگزین نکن",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["criterionId", "score", "maxScore", "note"],
              properties: {
                criterionId: { type: "string", description: "عیناً یکی از شناسه‌های rubric همان سؤال" },
                score: { type: "number", description: "نمرهٔ همین معیار، بین صفر و سقف خودش" },
                maxScore: { type: "number", minimum: 0, description: "برابر points همان معیار در rubric" },
                note: { type: "string", description: "شاهد کوتاه از پاسخ برای این نمرهٔ معیار" },
              },
            },
          },
          flags: { type: "array", items: { type: "string" } },
        },
      },
    },
    flags: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "severity", "message", "questionId", "page"],
        properties: {
          type: { type: "string", enum: ["illegible", "low_confidence", "low_quality", "missing_answer", "missing_page", "ambiguous", "multiple_answers", "rubric_mismatch", "grade_boundary", "other"] },
          severity: { type: "string", enum: ["info", "warning", "critical"] },
          message: { type: "string" },
          questionId: { type: "string" },
          page: { type: ["number", "null"] },
        },
      },
    },
  },
} as const;
