import type { Question } from "./types";
import { faNumber } from "./utils";

const OBJECTIVE_TYPES = new Set(["multiple_choice", "multiple_response", "true_false", "fill_blank"]);

function questionNumbers(questions: Question[]): string {
  const numbers = [...new Set(questions.map((question) => question.number))].sort((left, right) => left - right);
  return numbers.slice(0, 8).map((number) => faNumber(number, 0)).join("، ")
    + (numbers.length > 8 ? ` و ${faNumber(numbers.length - 8, 0)} شمارهٔ دیگر` : "");
}

/** Build one visible, deduplicated summary without dropping any grading-critical limitation. */
export function summarizeQuestionDraftLimitations(questions: Question[], warningNotes: string[] = []): string[] {
  const limitations: string[] = [];
  const addQuestions = (items: Question[], message: (numbers: string) => string) => {
    if (items.length) limitations.push(message(questionNumbers(items)));
  };

  addQuestions(
    questions.filter((question) => question.promptUnavailable || !question.prompt.trim()),
    (numbers) => `صورت سؤال ${numbers} در فایل موجود یا خوانا نبود؛ متنِ غایب بازسازی نشده و شماره‌ها جابه‌جا نمی‌شوند.`,
  );
  addQuestions(
    questions.filter((question) => !question.answer.trim()),
    (numbers) => `کلید/پاسخ مرجع سؤال ${numbers} موجود یا خوانا نیست؛ آن را از اصل تکمیل کنید و پاسخ حدسی به کار نمی‌رود.`,
  );
  addQuestions(
    questions.filter((question) => !(question.maxScore > 0)),
    (numbers) => `نمرهٔ کل سؤال ${numbers} صریح نیست؛ برای ادامه نمرهٔ مثبت را از روی اصل تعیین کنید؛ از جمع معیارها حدس زده نمی‌شود.`,
  );
  addQuestions(
    questions.filter((question) =>
      (question.promptUnavailable || question.answerKeyRequiresRubric)
      && !OBJECTIVE_TYPES.has(question.type)
      && !question.rubric.length,
    ),
    (numbers) => `پاسخ تشریحی/متنی سؤال ${numbers} معیار صریح ندارد؛ نمرهٔ خودکار حدس زده نمی‌شود و پاسخ برای تصمیم معلم می‌ماند.`,
  );
  addQuestions(
    questions.filter((question) => question.rubric.length > 0
      && Math.abs(question.rubric.reduce((sum, criterion) => sum + criterion.points, 0) - question.maxScore) > 0.001),
    (numbers) => `جمع معیارهای بارم سؤال ${numbers} با نمرهٔ کل برابر نیست؛ اختلاف را با اصل اصلاح یا توضیح دهید؛ تأیید آزمون تا آن زمان متوقف است.`,
  );
  addQuestions(
    questions.filter((question) => question.answerKeyNeedsReview),
    (numbers) => `کلید یا علامت سؤال ${numbers} هنوز پرچم بازبینی دارد؛ نمرهٔ خودکار آن قطعی نمی‌شود و باید با اصل مقابله شود.`,
  );

  const notes = [...new Set(warningNotes.map((note) => note.trim()).filter(Boolean))];
  if (notes.some((note) => /(?:شماره|ردیف).*(?:تکراری|نامعتبر|جاافتاده|جا نمانده|دیده نشد|وصل نشد|معتبر نداشت|یگانه)/.test(note))) {
    limitations.push("شماره‌های تکراری، نامعتبر یا جاافتاده به‌طور حدسی به سؤال وصل نشده‌اند؛ نگاشت شماره‌ها را با اصل بررسی کنید.");
  }
  if (notes.some((note) => /(?:بازخوانی|بازیابی).*(?:تکمیلی|هدفمند|کامل نشد|متوقف|پاسخ معتبر نداد|سقف امن)/.test(note))) {
    limitations.push("بازخوانی یا بازیابی تکمیلی کامل نشد؛ دادهٔ خوانده‌شده حفظ شده، اما ممکن است بخشی از سؤال/کلید/بارم هنوز ناقص باشد.");
  }
  if (notes.some((note) => /(?:مبهم|ابهام|ناخوانا|علامت.*نامعتبر|گزینه.*تکراری)/.test(note))
    && !questions.some((question) => question.answerKeyNeedsReview)) {
    limitations.push("یک یا چند بخش از کلید یا علامت خوانا و قطعی نیست؛ با تصویر اصلی تطبیق دهید و برای مورد مبهم نمرهٔ خودکار نپذیرید.");
  }
  if (notes.length) {
    limitations.push(`${faNumber(notes.length)} نکتهٔ خواندن ثبت شده است؛ متن کامل همهٔ نکته‌ها در جزئیات همین بخش حفظ شده و باید با فایل اصلی مقایسه شود.`);
  }

  return [...new Set(limitations)];
}
