import type { AnswerKeyDraft, AnswerKeyDraftEntry, Question } from "./types";
import { normalizeAnswer, round, uid } from "./utils";

type BuiltQuestionsFromKey = {
  questions: Question[];
  warnings: string[];
};

const PERSIAN_OPTION_LABELS = ["الف", "ب", "ج", "د", "ه", "و"];

function parseOptionLabel(value: string): number | undefined {
  const answer = normalizeAnswer(value);
  const labelledNumber = answer.match(/^گزینه(?: شماره)?\s*(\d+)$/);
  if (labelledNumber) {
    const index = Number(labelledNumber[1]);
    return index >= 1 && index <= 30 ? index : undefined;
  }
  const letter = answer.match(/^(?:گزینه(?: شماره)?\s*)?(الف|ب|ج|د|ه|و|[a-f])$/)?.[1];
  if (!letter) return undefined;
  const persianIndex = PERSIAN_OPTION_LABELS.indexOf(letter);
  return persianIndex >= 0 ? persianIndex + 1 : "abcdef".indexOf(letter) + 1;
}

function optionIndicesFromKey(entry: AnswerKeyDraftEntry): { indices: number[]; invalid: boolean } {
  if (entry.selectedOptions.length) {
    const unique = [...new Set(entry.selectedOptions)];
    const invalid = unique.length !== entry.selectedOptions.length
      || unique.some((index) => !Number.isInteger(index) || index < 1 || index > 30);
    return { indices: invalid ? [] : unique, invalid };
  }

  // A bare number may be a mathematical/short answer, so a numeric label is only treated as an
  // option when the key explicitly says “option 2”. Persian/Latin option letters are unambiguous.
  const parts = entry.answer.split(/[,،;؛|\n]+|\s+و\s+/).map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return { indices: [], invalid: false };
  const parsed = parts.map(parseOptionLabel);
  if (parsed.some((index) => index === undefined)) return { indices: [], invalid: false };
  const indices = parsed as number[];
  const unique = [...new Set(indices)];
  return { indices: unique, invalid: unique.length !== indices.length };
}

function optionLabel(index: number): string {
  return PERSIAN_OPTION_LABELS[index - 1] ?? `گزینهٔ ${index}`;
}

/**
 * Build reviewable, number-linked grading rows when a teacher has only a numbered answer key.
 *
 * The missing question statement is never inferred. Objective answers can still use a directly
 * transcribed option label. An open-response question is held for teacher review unless the key
 * contains a complete, explicit rubric whose points match an explicit question total.
 */
export function buildQuestionsFromAnswerKeyDraft(draft: AnswerKeyDraft): BuiltQuestionsFromKey {
  const warnings = draft.warnings.map((warning) => warning.trim()).filter(Boolean);
  const counts = new Map<number, number>();
  for (const entry of draft.answers) {
    if (Number.isInteger(entry.questionNumber) && entry.questionNumber > 0) {
      counts.set(entry.questionNumber, (counts.get(entry.questionNumber) ?? 0) + 1);
    }
  }

  const ambiguousNumbers = new Set([...counts.entries()].filter(([, count]) => count > 1).map(([number]) => number));
  for (const number of ambiguousNumbers) {
    warnings.push(`شمارهٔ ${number} در کلید بیش از یک ردیف دارد؛ این ردیف‌ها خودکار به آزمون وصل نشدند تا پاسخ‌ها جابه‌جا نشوند.`);
  }
  const validNumbers = [...counts.keys()].sort((left, right) => left - right);
  if (validNumbers.length > 1) {
    const missingNumbers: number[] = [];
    for (let number = validNumbers[0] + 1; number < validNumbers[validNumbers.length - 1]; number += 1) {
      if (!counts.has(number)) missingNumbers.push(number);
    }
    if (missingNumbers.length) {
      const listed = missingNumbers.slice(0, 20).join("، ");
      warnings.push(`شماره‌های ${listed}${missingNumbers.length > 20 ? ` و ${missingNumbers.length - 20} شمارهٔ دیگر` : ""} میان ردیف‌های خوانده‌شده در کلید دیده نشدند؛ اگر این سؤال‌ها وجود دارند، شماره و پاسخشان را با اصل کلید بررسی کنید.`);
    }
  }

  const questions: Question[] = [];
  for (const entry of draft.answers) {
    const number = entry.questionNumber;
    if (!Number.isInteger(number) || number <= 0) {
      warnings.push("یک ردیف کلید شمارهٔ معتبر نداشت و برای جلوگیری از اتصال به سؤال اشتباه وارد تصحیح نشد.");
      continue;
    }
    if (ambiguousNumbers.has(number)) continue;

    const sourceIssues = entry.issues.map((issue) => issue.trim()).filter(Boolean);
    const rubric = (entry.rubric ?? []).map((criterion) => ({
      id: uid("rubric"),
      label: criterion.label,
      description: criterion.description,
      points: criterion.points,
    }));
    const rubricTotal = round(rubric.reduce((sum, criterion) => sum + criterion.points, 0), 2);
    const maxScore = entry.maxScore ?? 0;
    const answer = entry.answer.trim();
    const parsedOptions = optionIndicesFromKey(entry);
    const invalidOptionMarks = parsedOptions.invalid;
    const optionIndices = parsedOptions.indices;
    const isObjective = optionIndices.length > 0 && !rubric.length;
    const answerKeyRequiresRubric = !isObjective && rubric.length === 0;
    const type = isObjective
      ? optionIndices.length > 1 ? "multiple_response" : "multiple_choice"
      : "short_answer";
    const optionCount = isObjective ? Math.max(4, ...optionIndices) : 0;
    const options = Array.from({ length: optionCount }, (_, index) => `گزینهٔ ${optionLabel(index + 1)}`);
    const keyAnswer = isObjective
      ? optionIndices.map((index) => options[index - 1]).join("، ")
      : answer;

    const reviewReasons: string[] = [];
    if (isObjective) {
      reviewReasons.push("فایل سؤال یا نقشهٔ سؤال موجود نیست؛ نوع تک‌پاسخی/چندپاسخی و تعداد واقعی گزینه‌ها باید توسط معلم مقابله شود.");
      warnings.push(`سؤال ${number}: نوع تستی و تعداد واقعی گزینه‌ها از کلید تنها قطعی نیست؛ پیش از تصحیح آن را بررسی کنید.`);
    }
    if (!entry.complete || sourceIssues.length) {
      reviewReasons.push(...sourceIssues);
      if (!entry.complete && !sourceIssues.length) reviewReasons.push("خواندن این ردیف کامل نبود.");
      warnings.push(`سؤال ${number}: کلید کامل یا بی‌ابهام نبود؛ پاسخ و بارم را با تصویر اصلی مقابله کنید.${sourceIssues.length ? ` ${sourceIssues.join(" ")}` : ""}`);
    }
    if (invalidOptionMarks) {
      reviewReasons.push("شمارهٔ گزینهٔ خوانده‌شده در کلید تکراری یا نامعتبر بود.");
      warnings.push(`سؤال ${number}: برچسب گزینه تکراری یا نامعتبر بود؛ پاسخ تستی بدون بررسی معلم به کار نخواهد رفت.`);
    }
    if (maxScore <= 0) {
      reviewReasons.push("نمرهٔ کل سؤال در کلید مشخص یا خوانا نبود.");
      warnings.push(`سؤال ${number}: نمرهٔ کل قابل اتکایی در کلید نیست؛ برای ادامه نمره را دستی تعیین کنید؛ نمره‌ای از جمع معیارها حدس زده نشد.`);
    }
    if (!answer && !optionIndices.length) {
      reviewReasons.push("پاسخ مرجع خوانا نبود.");
      warnings.push(`سؤال ${number}: پاسخ مرجع در کلید خوانا نبود؛ تا تکمیل دستی این سؤال قابل تصحیح نیست.`);
    }
    if (rubric.length && maxScore > 0 && Math.abs(rubricTotal - maxScore) > 0.001) {
      reviewReasons.push(`جمع معیارهای صریح (${rubricTotal}) با نمرهٔ کل (${maxScore}) برابر نیست.`);
      warnings.push(`سؤال ${number}: جمع معیارهای صریح (${rubricTotal}) با نمرهٔ کل (${maxScore}) برابر نیست؛ معیارها حفظ شدند، اما پیش از تأیید باید این اختلاف اصلاح یا توضیح داده شود.`);
    }
    if (!isObjective && !rubric.length) {
      reviewReasons.push("برای پاسخ تشریحی/متنی معیار نمره‌دهی صریح در کلید نیست.");
      warnings.push(`سؤال ${number}: معیار بارم تشریحی در کلید ثبت نشده؛ نمرهٔ خودکار حدس زده نمی‌شود و پاسخ هر دانش‌آموز برای بررسی معلم می‌ماند.`);
    }
    if (rubric.some((criterion) => !criterion.label.trim())) {
      reviewReasons.push("عنوان یکی از معیارهای بارم خالی است.");
    }

    questions.push({
      id: uid("question"),
      number,
      type,
      prompt: "صورت سؤال در فایل‌های ارسالی موجود نیست.",
      promptUnavailable: true,
      answerKeyNeedsReview: reviewReasons.length > 0,
      answerKeyRequiresRubric,
      ...(reviewReasons.length ? { answerKeyReviewNote: [...new Set(reviewReasons)].join(" ").slice(0, 2000) } : {}),
      maxScore,
      answer: keyAnswer,
      options,
      acceptedAnswers: [],
      partialCredit: false,
      errorCarriedForward: false,
      rubric,
    });
  }

  if (!questions.length) warnings.push("هیچ ردیف شماره‌دار یکتایی برای ساخت سؤال‌های قابل‌تصحیح پیدا نشد؛ کلید مستقل حفظ شد و چیزی حدس زده نشد.");
  return { questions, warnings: [...new Set(warnings)].slice(0, 100) };
}
