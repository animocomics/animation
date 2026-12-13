/**
 * How many model calls a sheet needs, given what the model can hold.
 *
 * The grading path used to make one request per sheet: every page in, every question out. That is
 * fine for a model with a large window and a large output budget, and impossible for anything
 * smaller — an 8k-context model refuses the pages, a 2k-output model truncates the answer halfway
 * through question four, and both look like "the model is bad" instead of "the request was too big".
 *
 * The fix is arithmetic, not a different model: estimate what one call costs, and when it does not
 * fit, cut the work into calls whose results can be merged — pages, questions, or both. The merge is
 * safe because a question's mark depends on its own answer, not on the other questions' marks.
 *
 * Two things decide how much can be cut in one go, and both are the vendor's, not ours:
 *
 *  - how many pages one call may carry (the context window);
 *  - how many questions one answer may contain (the output budget, and — often the real limit — how
 *    many images the provider accepts in one request).
 *
 * Everything is overridable, because the right numbers depend on the vendor:
 *
 *   NOMREH_CALL_INPUT_TOKENS    context window to plan against (0/unset = vendor window, else one call)
 *   NOMREH_CALL_OUTPUT_TOKENS   output budget per call     (0/unset = NOMREH_MAX_OUTPUT_TOKENS, else 32768)
 *   NOMREH_IMAGE_TOKENS         what one page image costs  (default 1200)
 *   NOMREH_QUESTION_TOKENS      what one graded question costs in the answer (default 260)
 *   NOMREH_MAX_CALLS            refuse instead of planning more calls than this (default 12)
 *   NOMREH_MAX_PAGES_PER_CALL   images in one request      (0/unset = the provider's own limit)
 *   NOMREH_CALL_INTERVAL_MS     pause between calls        (default 0)
 *   NOMREH_GRADING_BUDGET_MS    stop planning past this    (default 0 = no deadline)
 */

/** Context windows, when the vendor is not configured explicitly. Assumed low, never high. */
export function vendorContextWindow(provider: string): number {
  if (provider === "gemini") return 1_000_000;
  if (provider === "openai" || provider === "openrouter") return 128_000;
  if (provider === "kaya" || provider === "gapgpt" || provider === "tokenrouter") return 32_000;
  return 16_000;
}

import { providerMaxFiles } from "./provider-traits";
import type { ProviderId } from "../types";

export interface CallBudget {
  /** Context window to plan against. 0 means "one call for the pages, as before". */
  inputTokens: number;
  /** Output budget one call can produce. 0 means "no output split". */
  outputTokens: number;
  /** What one page image costs in the input. */
  imageTokens: number;
  /** What one graded question costs in the output, including rationale and criteria. */
  questionTokens: number;
  /** Past this, the plan is refused rather than run. */
  maxCalls: number;
  /** Most page images one call may carry. 0 means "no cap known", which is not the same as unlimited. */
  maxFilesPerCall: number;
  /** Pause between calls, so a rate-limited free tier is not asked twelve times in one second. */
  intervalMs: number;
  /** Wall-clock limit for the whole planned run. Calls are dropped from the plan past it. */
  deadlineMs: number;
}

export interface GradingCallPlan {
  /** One entry per model call: which page files go in, which questions are answered. */
  groups: Array<{ files: number[]; questionIds: string[] }>;
  /** Questions no call covers, because the deadline or the cap dropped them. Never silently graded. */
  uncovered: string[];
  /** True when the plan exceeds the call cap; the caller should refuse with an explanation. */
  oversize: boolean;
  /** Human-readable reasons, in Persian, for the step log and the error message. */
  notes: string[];
}

function numberSetting(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * The budget the request path will use.
 *
 * `NOMREH_MAX_OUTPUT_TOKENS` is read here as well as in the provider call: the two numbers must
 * agree, or the plan promises room the request does not actually ask for.
 *
 * `NOMREH_CALL_INPUT_TOKENS` defaults to the vendor's window rather than to zero. Zero used to mean
 * "one call", which quietly made the default path the one shape a small model cannot serve — the
 * opposite of what the product claims. Now the default asks what the vendor can hold, and a vendor
 * whose window is not known is assumed small.
 */
export function callBudget(env: NodeJS.ProcessEnv = process.env, provider = ""): CallBudget {
  const maxOutput = numberSetting(env.NOMREH_MAX_OUTPUT_TOKENS, 32768, 1024, 65536);
  return {
    inputTokens: numberSetting(env.NOMREH_CALL_INPUT_TOKENS, provider ? vendorContextWindow(provider) : 0, 0, 4_000_000),
    outputTokens: numberSetting(env.NOMREH_CALL_OUTPUT_TOKENS, 0, 0, 65536) || maxOutput,
    imageTokens: numberSetting(env.NOMREH_IMAGE_TOKENS, 1200, 100, 20000),
    questionTokens: numberSetting(env.NOMREH_QUESTION_TOKENS, 260, 40, 4000),
    /*
     * 12 was enough while a PDF could not exceed 20 pages, and it is not enough now.
     *
     * A call carries one page group and one question group; a 40-page scanned sheet at 5 images per
     * call is 8 calls before any question grouping is considered. Leaving the cap at 12 would refuse
     * exactly the sheets the higher page limit was raised to accept — and refuse them with "too many
     * calls" instead of "too many pages", which is a worse sentence for the same wall.
     *
     * The ceiling is 60 because the host's egress allowance is the real limit (120 requests per 20
     * minutes, see provider-rate-limit.ts): a plan above 60 calls cannot finish inside one window
     * even when nothing else is running. Operators with a larger allowance raise both numbers.
     */
    maxCalls: numberSetting(env.NOMREH_MAX_CALLS, 40, 1, 60),
    /* The vendor's own limit, unless the operator has measured a different one. */
    maxFilesPerCall: provider
      ? providerMaxFiles(provider as ProviderId, env.NOMREH_MAX_PAGES_PER_CALL)
      : numberSetting(env.NOMREH_MAX_PAGES_PER_CALL, 0, 0, 30),
    intervalMs: numberSetting(env.NOMREH_CALL_INTERVAL_MS, 0, 0, 60_000),
    deadlineMs: numberSetting(env.NOMREH_GRADING_BUDGET_MS, 0, 0, 3_600_000),
  };
}

/**
 * A deliberately pessimistic character-to-token ratio.
 *
 * Persian costs more tokens per character than English, and a prompt that is mostly JSON costs
 * more again. 2.2 characters per token over-states the count, which is the safe direction: an
 * over-estimate splits one call more than it has to, an under-estimate truncates an answer.
 */
export function estimateTextTokens(text: string): number {
  return Math.ceil(String(text || "").length / 2.2);
}

/** Splits a list into consecutive slices of at most `size` items. */
function slice<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

/**
 * Plans the calls for one sheet.
 *
 * Both limits are applied, in this order, because they constrain different things:
 *
 *  - the input limit decides how many **page images** one call may carry;
 *  - the output limit decides how many **questions** one answer may contain.
 *
 * When both bind, the plan is their product, and that is honest rather than clever: nothing on a
 * sheet says which question is answered on which page, so a call that carries pages 1–2 has to be
 * asked about every question — the ones it cannot see it will leave blank, and blank loses to a real
 * answer at merge time. Skipping them would be cheaper and would silently drop any question the
 * first guess got wrong.
 *
 * What the product *can* avoid is repeating itself: the calls on one page group are made in order,
 * each one told what has already been answered, so the answer stays short enough to finish. That is
 * a saving in output tokens, not in calls.
 *
 * `deadlineMs` is the operator's wall clock, not ours. Past it, the remaining calls are kept out of
 * the plan and their questions are reported as uncovered, so the run ends with a result that names
 * what it did not reach instead of being killed by a proxy with no result at all.
 */
export function planGradingCalls(input: {
  promptTokens: number;
  fileTokens: number[];
  questions: Array<{ id: string }>;
  budget: CallBudget;
  /** Estimated seconds one call takes, for the deadline arithmetic. 0 = unknown, do not predict. */
  callSeconds?: number;
}): GradingCallPlan {
  const { promptTokens, fileTokens, questions, budget } = input;
  const notes: string[] = [];
  const fileIndexes = fileTokens.map((_, index) => index);
  const allQuestions = questions.map((question) => question.id);

  if (!allQuestions.length) return { groups: [], uncovered: [], oversize: false, notes: ["هیچ سؤالی برای تصحیح وجود ندارد."] };

  /* Which page groups fit the context — and the provider's own image count, when that is lower. */
  let fileGroups: number[][] = [fileIndexes];
  if (budget.inputTokens > 0) {
    fileGroups = [];
    let current: number[] = [];
    let used = promptTokens;
    for (const index of fileIndexes) {
      const cost = fileTokens[index] || 0;
      if (current.length && used + cost > budget.inputTokens) {
        fileGroups.push(current);
        current = [];
        used = promptTokens;
      }
      current.push(index);
      used += cost;
    }
    if (current.length) fileGroups.push(current);
    if (fileGroups.length > 1) notes.push(`صفحه‌ها به ${fileGroups.length} دسته شکسته شد تا در پنجرهٔ ${budget.inputTokens} توکن جا شود.`);
    /* One page that alone exceeds the window cannot be helped by splitting the request; it is sent
     * alone and the vendor's own refusal (if any) is reported. */
    const alone = fileGroups.find((group) => group.length === 1 && (fileTokens[group[0]] || 0) + promptTokens > budget.inputTokens);
    if (alone) notes.push("یک صفحه به‌تنهایی از پنجرهٔ اعلام‌شده بزرگ‌تر است؛ همان صفحه جداگانه فرستاده می‌شود.");
  }
  if (budget.maxFilesPerCall > 0) {
    const before = fileGroups.length;
    const capped = fileGroups.flatMap((group) => slice(group, budget.maxFilesPerCall));
    if (capped.length > before) {
      notes.push(`هر درخواست حداکثر ${budget.maxFilesPerCall} تصویر می‌پذیرد؛ صفحه‌ها به ${capped.length} دسته تقسیم شدند.`);
    }
    fileGroups = capped;
  }

  /* Which question groups fit the answer budget. */
  let questionGroups: string[][] = [allQuestions];
  if (budget.outputTokens > 0) {
    const perCall = Math.max(1, Math.floor(budget.outputTokens / Math.max(1, budget.questionTokens)));
    questionGroups = slice(allQuestions, perCall);
    if (questionGroups.length > 1) {
      notes.push(`سؤال‌ها به ${questionGroups.length} پاسخ شکسته شد: هر پاسخ تا ${perCall} سؤال در ${budget.outputTokens} توکن جا می‌شود.`);
    }
  }

  /* Every page group is asked about every question group. The calls within one row are made in
   * order, each with the answers so far, so only the missing questions are written out. */
  const groups: Array<{ files: number[]; questionIds: string[] }> = [];
  for (const files of fileGroups) {
    for (const questionIds of questionGroups) groups.push({ files, questionIds });
  }
  if (fileGroups.length > 1 && questionGroups.length > 1) {
    notes.push(`در مجموع ${groups.length} تماس لازم است: ${fileGroups.length} دستهٔ صفحه × ${questionGroups.length} دستهٔ سؤال. هر تماس پشت سر هم و با پاسخ‌های قبلی اجرا می‌شود تا هم مدل کوچک کم نیاورد و هم نرخ درخواست سرویس‌دهنده پر نشود.`);
  }

  /* The cap. Past it the plan is refused, because a half-graded sheet presented as a score is worse
   * than a clear refusal. */
  let oversize = groups.length > budget.maxCalls;
  /* A refused plan keeps its calls: the caller refuses with the count and the notes, and the operator
   * needs both to decide what to change. Only `oversize` decides whether they run. */
  let kept = groups;
  const uncovered: string[] = [];
  if (oversize) {
    notes.push(
      `این برگه ${groups.length} تماس با مدل لازم دارد و سقف ${budget.maxCalls} است. ` +
        "سقف را با NOMREH_MAX_CALLS بالا ببرید، یا برگه را به چند فایل کوچک‌تر تقسیم کنید، یا مدلی با پنجرهٔ بزرگ‌تر انتخاب کنید.",
    );
  } else if (budget.deadlineMs > 0 && input.callSeconds && input.callSeconds > 0) {
    /* The deadline trims the tail of the plan instead of letting a proxy kill the whole run. */
    const fits = Math.max(1, Math.floor(budget.deadlineMs / (input.callSeconds * 1000)));
    if (fits < kept.length) {
      const dropped = kept.slice(fits);
      kept = kept.slice(0, fits);
      const answered = new Set(kept.flatMap((group) => group.questionIds));
      const missed = allQuestions.filter((id) => !answered.has(id));
      uncovered.push(...missed);
      notes.push(
        `زمان در نظر گرفته‌شده برای مرحلهٔ خواندن حدود ${Math.round(budget.deadlineMs / 1000)} ثانیه است؛ ${kept.length} تماس از ${groups.length} تماس انجام می‌شود و ${missed.length} سؤال بی‌نتیجه می‌ماند. ` +
          "همان سؤال‌ها در گزارش به‌عنوان «تصحیح نشده» علامت می‌خورند تا با نمرهٔ صفر اشتباه نشوند. " +
          "بازبینی دوم و پرسیدن دوبارهٔ پاسخ‌های ناقص، اگر لازم شوند، جدا از این زمان‌اند.",
      );
      oversize = false;
    }
  }
  return { groups: kept, uncovered, oversize, notes };
}

/**
 * Combines the answers of several calls about the same sheet.
 *
 * Two kinds of split exist and they collide, which is why this is not a plain concatenation:
 *
 *  - **questions split**: each call answers a different set, so every question appears once.
 *  - **pages split**: a call is asked about questions whose page it may not have seen, so a question
 *    can appear in several answers — blank in the call that never saw its page, answered in the one
 *    that did.
 *
 * So the rule is: an answer that contains a transcript wins over one that does not; between two real
 * answers the more confident one wins; and equal-confidence disagreement is *reported*, never
 * silently resolved. A merge that quietly picked one of two different marks for the same question
 * would be the worst possible behaviour for a grading system.
 */
export interface MergeableQuestion {
  questionId: string;
  transcript: string;
  score: number;
  confidence: number;
}

export interface MergeableResult<Q extends MergeableQuestion> {
  totalScore: number;
  maxScore: number;
  questions: Q[];
  flags: unknown[];
}

export function mergeGradingResults<Q extends MergeableQuestion, R extends MergeableResult<Q>>(
  parts: R[],
  onDisagreement?: (questionId: string, kept: number, dropped: number) => void,
): R {
  if (!parts.length) throw new Error("ادغام نتایج بدون هیچ تماسی فراخوانی شد.");
  const chosen = new Map<string, Q>();
  for (const part of parts) {
    for (const question of part.questions) {
      const current = chosen.get(question.questionId);
      if (!current) {
        chosen.set(question.questionId, question);
        continue;
      }
      const currentAnswered = Boolean(current.transcript.trim());
      const nextAnswered = Boolean(question.transcript.trim());
      if (!currentAnswered && nextAnswered) {
        chosen.set(question.questionId, question);
        continue;
      }
      if (currentAnswered !== nextAnswered) continue;
      if (question.confidence > current.confidence) {
        chosen.set(question.questionId, question);
        continue;
      }
      if (question.confidence === current.confidence && question.score !== current.score) {
        /* Same certainty, different mark: keep the first and say so. */
        onDisagreement?.(question.questionId, current.score, question.score);
      }
    }
  }

  const questions = [...chosen.values()];
  return {
    ...parts[0],
    totalScore: Math.round(questions.reduce((sum, question) => sum + question.score, 0) * 100) / 100,
    maxScore: Math.round(questions.reduce((sum, question) => sum + (Number((question as Q & { maxScore?: number }).maxScore) || 0), 0) * 100) / 100 || parts[0].maxScore,
    questions,
    flags: parts.flatMap((part) => part.flags),
  };
}
