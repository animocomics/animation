import type { AnswerKeyImportResult } from "./answer-key-import-schema";
import type { QuestionImportResult } from "./question-import-schema";
export type ImportProviderResponse<T> = {
  result: T;
  usage: { inputTokens: number; outputTokens: number };
};

/**
 * Split only the missing printed question numbers into small, output-bounded recovery calls.
 *
 * This is intentionally available only when one response saw the whole document and reported a
 * count. A transport slice cannot tell us which question numbers are missing from the PDF, and an
 * unnumbered/duplicate numbering scheme cannot be safely targeted by guessing.
 */
export function planQuestionImportRepairBatches(
  result: QuestionImportResult,
  maxQuestionsPerCall = 4,
  requestedQuestionNumbers?: number[],
): number[][] {
  const expected = result.expectedQuestionCount;
  const batchSize = Math.floor(maxQuestionsPerCall);
  if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 1 || expected > 200) return [];
  if (!Number.isFinite(batchSize) || batchSize < 1) return [];
  if (result.questions.some((question) =>
    !Number.isInteger(question.number) || question.number < 1 || question.number > expected,
  )) return [];

  const present = new Set(result.questions.map((question) => question.number));
  const candidates = requestedQuestionNumbers
    ? [...new Set(requestedQuestionNumbers)].filter((number) => Number.isInteger(number) && number >= 1 && number <= expected)
    : Array.from({ length: expected }, (_, index) => index + 1);
  const missing = candidates.filter((number) => !present.has(number));
  const batches: number[][] = [];
  for (let at = 0; at < missing.length; at += batchSize) batches.push(missing.slice(at, at + batchSize));
  return batches;
}

export type QuestionImportRecoveryResult = {
  responses: Array<ImportProviderResponse<QuestionImportResult>>;
  expectedQuestionCount?: number;
  attemptedCalls: number;
  missingQuestionNumbers: number[];
  recoveredQuestionNumbers: number[];
  unresolvedQuestionNumbers: number[];
  failure?: unknown;
};

/** Recover a truncated whole-document result with bounded, increasingly narrow question requests. */
export async function recoverMissingQuestionImportResponses(
  initial: ImportProviderResponse<QuestionImportResult>,
  options: {
    maxAdditionalCalls: number;
    intervalMs?: number;
    maxQuestionsPerCall?: number;
    /** Optional explicit targets, used for rereading missing answer keys/scores on present rows. */
    questionNumbers?: number[];
    call: (questionNumbers: number[]) => Promise<ImportProviderResponse<QuestionImportResult>>;
    onStep?: (input: { questionNumbers: number[]; callNumber: number }) => void;
  },
): Promise<QuestionImportRecoveryResult> {
  const batches = planQuestionImportRepairBatches(initial.result, options.maxQuestionsPerCall, options.questionNumbers);
  const missingQuestionNumbers = [...new Set(batches.flat())];
  const responses: Array<ImportProviderResponse<QuestionImportResult>> = [initial];
  const finiteCallLimit = Number.isFinite(options.maxAdditionalCalls)
    ? Math.max(0, Math.floor(options.maxAdditionalCalls))
    : 0;
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(0, options.intervalMs ?? 0) : 0;
  const queue = [...batches];
  const unresolved = new Set<number>();
  let attemptedCalls = 0;
  let failure: unknown;

  while (queue.length && attemptedCalls < finiteCallLimit) {
    const questionNumbers = queue.shift()!;
    if (intervalMs > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    options.onStep?.({ questionNumbers, callNumber: attemptedCalls + 1 });
    attemptedCalls += 1;
    try {
      const response = await options.call(questionNumbers);
      const requested = new Set(questionNumbers);
      const accepted = new Map<number, (typeof response.result.questions)[number]>();
      for (const question of response.result.questions) {
        if (requested.has(question.number) && !accepted.has(question.number)) {
          accepted.set(question.number, question);
        }
      }
      const { expectedQuestionCount: _partialCount, ...partialResult } = response.result;
      responses.push({
        result: { ...partialResult, questions: [...accepted.values()] },
        usage: response.usage,
      });

      const stillMissing = questionNumbers.filter((number) => !accepted.has(number));
      if (stillMissing.length && questionNumbers.length > 1) {
        const splitSize = Math.max(1, Math.ceil(questionNumbers.length / 2));
        const narrower: number[][] = [];
        for (let at = 0; at < stillMissing.length; at += splitSize) {
          narrower.push(stillMissing.slice(at, at + splitSize));
        }
        queue.unshift(...narrower);
      } else {
        stillMissing.forEach((number) => unresolved.add(number));
      }
    } catch (error) {
      failure = error;
      queue.unshift(questionNumbers);
      break;
    }
  }

  const recoveredQuestionNumbers = [...new Set(
    responses.slice(1).flatMap((response) => response.result.questions.map((question) => question.number)),
  )].sort((left, right) => left - right);
  const recovered = new Set(recoveredQuestionNumbers);
  const unresolvedQuestionNumbers = [...new Set([...queue.flat(), ...unresolved])]
    .filter((number) => missingQuestionNumbers.includes(number) && !recovered.has(number))
    .sort((left, right) => left - right);

  return {
    responses,
    expectedQuestionCount: initial.result.expectedQuestionCount,
    attemptedCalls,
    missingQuestionNumbers,
    recoveredQuestionNumbers,
    unresolvedQuestionNumbers,
    ...(failure === undefined ? {} : { failure }),
  };
}

/**
 * Apply a focused reread only to fields that were absent in the first pass. Conflicting
 * non-empty answers, scores or rubrics remain untouched and become review warnings.
 */
export function mergeFocusedQuestionRecovery(
  original: QuestionImportResult,
  recovered: QuestionImportResult[],
  targetNumbers: number[],
): { result: QuestionImportResult; improvedQuestionNumbers: number[]; warnings: string[] } {
  const targets = new Set(targetNumbers);
  const rows = [...original.questions];
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row.number, (counts.get(row.number) ?? 0) + 1);
  const improved = new Set<number>();
  const warnings: string[] = [];

  for (const candidate of recovered.flatMap((result) => result.questions)) {
    const number = candidate.number;
    if (!targets.has(number)) continue;
    const matches = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.number === number);
    if (matches.length > 1 || (matches.length === 1 && (counts.get(number) ?? 0) !== 1)) {
      warnings.push(`بازخوانی هدفمند سؤال ${number} به ردیف تکراری وصل نشد؛ پاسخ و نمرهٔ اولیه تغییر نکردند.`);
      continue;
    }
    if (!matches.length) {
      if (candidate.prompt.trim() || candidate.answer.trim()) {
        rows.push(candidate);
        counts.set(number, 1);
        improved.add(number);
      }
      continue;
    }

    const { row: previous, index } = matches[0];
    const next = { ...previous };
    let changed = false;
    const filledAnswer = !previous.answer.trim() && Boolean(candidate.answer.trim());
    const filledScore = !(previous.maxScore > 0) && candidate.maxScore > 0;
    const filledPrompt = !previous.prompt.trim() && Boolean(candidate.prompt.trim());
    const filledOptions = previous.options.filter(Boolean).length === 0 && candidate.options.filter(Boolean).length >= 2;
    if (filledAnswer) next.answer = candidate.answer;
    else if (previous.answer.trim() && candidate.answer.trim() && previous.answer.trim() !== candidate.answer.trim()) {
      warnings.push(`سؤال ${number}: دو خوانش پاسخ مرجع متفاوت بود؛ پاسخ اولیه حفظ شد تا با کلید مقابله شود.`);
    }
    if (filledScore) next.maxScore = candidate.maxScore;
    else if (previous.maxScore > 0 && candidate.maxScore > 0 && Math.abs(previous.maxScore - candidate.maxScore) > 0.001) {
      warnings.push(`سؤال ${number}: دو خوانش نمرهٔ کل (${previous.maxScore} و ${candidate.maxScore}) متفاوت بود؛ نمرهٔ اولیه حدسی عوض نشد.`);
    }
    if (filledPrompt) next.prompt = candidate.prompt;
    if (previous.type === "unknown" && candidate.type !== "unknown") next.type = candidate.type;
    if (filledOptions) next.options = candidate.options;

    const rubricSignature = (rubric: typeof previous.rubric) => JSON.stringify(rubric.map((criterion) => ({
      label: criterion.label.trim().replace(/\s+/g, " "),
      description: criterion.description.trim().replace(/\s+/g, " "),
      points: criterion.points,
    })));
    if (!previous.rubric.length && candidate.rubric.length && candidate.complete && candidate.issues.length === 0) {
      next.rubric = candidate.rubric;
    } else if (previous.rubric.length && candidate.rubric.length && rubricSignature(previous.rubric) !== rubricSignature(candidate.rubric)) {
      warnings.push(`سؤال ${number}: دو خوانش ریزبارم متفاوت بود؛ معیارهای اولیه حفظ شدند تا با برگه مقابله شوند.`);
    }

    const staleIssue = (issue: string) =>
      (filledAnswer && /کلید|پاسخ مرجع|پاسخ درست/i.test(issue))
      || (filledScore && /نمره|بارم کل/i.test(issue))
      || (filledPrompt && /صورت سؤال|متن سؤال/i.test(issue));
    next.issues = [...new Set([
      ...previous.issues.filter((issue) => !staleIssue(issue)),
      ...candidate.issues,
    ])].slice(0, 20);
    if (candidate.complete && !candidate.issues.length && next.prompt.trim() && next.answer.trim() && next.maxScore > 0 && next.type !== "unknown") {
      next.complete = true;
    }
    changed = filledAnswer || filledScore || filledPrompt || filledOptions || next.type !== previous.type
      || rubricSignature(next.rubric) !== rubricSignature(previous.rubric)
      || JSON.stringify(next.issues) !== JSON.stringify(previous.issues)
      || next.complete !== previous.complete;
    if (changed) {
      rows[index] = next;
      improved.add(number);
    }
  }

  const resultWarnings = [...new Set([...original.warnings, ...recovered.flatMap((result) => result.warnings)])].slice(0, 100);
  return {
    result: {
      ...original,
      questions: rows,
      warnings: resultWarnings,
    },
    improvedQuestionNumbers: [...improved].sort((a, b) => a - b),
    warnings: [...new Set(warnings)],
  };
}

/** Combine partial question reads; the ordinary validator deduplicates only after checking each row. */
export function mergeQuestionProviderResponses(
  responses: Array<ImportProviderResponse<QuestionImportResult>>,
  imageCount: number,
  options: { addTransportBatchWarning?: boolean; expectedQuestionCount?: number } = {},
): ImportProviderResponse<QuestionImportResult> {
  const warnings = [...new Set(responses.flatMap((response) => response.result.warnings))];
  const addTransportBatchWarning = options.addTransportBatchWarning ?? responses.length > 1;
  if (addTransportBatchWarning && responses.length > 1) {
    warnings.push(`همهٔ ${imageCount} تصویر به‌ترتیب در ${responses.length} درخواست ارسال شدند تا سقف تصویر هر درخواست رعایت شود؛ تعداد سؤال‌های پیش‌نویس را با همهٔ صفحه‌های PDF تطبیق دهید.`);
  }
  const expectedQuestionCount = options.expectedQuestionCount
    ?? (responses.length === 1 ? responses[0]?.result.expectedQuestionCount : undefined);
  return {
    result: {
      questions: responses.flatMap((response) => response.result.questions),
      warnings: [...new Set(warnings)].slice(0, 100),
      ...(expectedQuestionCount === undefined ? {} : { expectedQuestionCount }),
    },
    usage: responses.reduce((sum, response) => ({
      inputTokens: sum.inputTokens + response.usage.inputTokens,
      outputTokens: sum.outputTokens + response.usage.outputTokens,
    }), { inputTokens: 0, outputTokens: 0 }),
  };
}

function answerSignature(entry: AnswerKeyImportResult["answers"][number]): string {
  return JSON.stringify({
    answer: entry.answer.trim().replace(/\s+/g, " "),
    selectedOptions: [...entry.selectedOptions].sort((left, right) => left - right),
    maxScore: entry.maxScore,
    rubric: entry.rubric.map((criterion) => ({
      label: criterion.label.trim().replace(/\s+/g, " "),
      description: criterion.description.trim().replace(/\s+/g, " "),
      points: criterion.points,
    })),
  });
}

/** Merge answer-key batches conservatively; conflicting complete observations remain explicitly unresolved. */
export function mergeAnswerKeyProviderResponses(
  responses: Array<ImportProviderResponse<AnswerKeyImportResult>>,
  imageCount: number,
): ImportProviderResponse<AnswerKeyImportResult> {
  const byQuestion = new Map<number, AnswerKeyImportResult["answers"]>();
  for (const entry of responses.flatMap((response) => response.result.answers)) {
    const entries = byQuestion.get(entry.questionNumber) ?? [];
    entries.push(entry);
    byQuestion.set(entry.questionNumber, entries);
  }

  const answers = [...byQuestion.entries()].sort(([left], [right]) => left - right).map(([questionNumber, entries]) => {
    const complete = entries.filter((entry) => entry.complete && entry.issues.length === 0);
    if (complete.length) {
      const signatures = new Set(complete.map(answerSignature));
      if (signatures.size === 1) return complete[0];
      return {
        questionNumber,
        answer: "",
        selectedOptions: [],
        maxScore: null,
        rubric: [],
        complete: false,
        issues: ["دو دستهٔ تصویر برای این شماره پاسخ یا بارم متفاوت نشان دادند؛ کلید باید با برگهٔ اصلی بررسی شود."],
      };
    }

    const informativeness = (entry: AnswerKeyImportResult["answers"][number]) =>
      entry.answer.trim().length + entry.selectedOptions.length * 20 + entry.rubric.length * 80;
    const mostInformative = [...entries].sort((left, right) => informativeness(right) - informativeness(left))[0];
    return {
      ...mostInformative,
      complete: false,
      issues: [...new Set(entries.flatMap((entry) => entry.issues))].slice(0, 20),
    };
  });

  const warnings = [...new Set(responses.flatMap((response) => response.result.warnings))];
  if (responses.length > 1) {
    warnings.push(imageCount
      ? `همهٔ ${imageCount} تصویر کلید به‌ترتیب در ${responses.length} درخواست خوانده شدند؛ پاسخ‌های تکراری با هم سنجیده شدند و تعارض‌ها حدس زده نشدند.`
      : `متن دقیق کلید در ${responses.length} درخواست خوانده شد؛ پاسخ‌های تکراری با هم سنجیده شدند و تعارض‌ها حدس زده نشدند.`);
  }
  const usage = responses.reduce((sum, response) => ({
    inputTokens: sum.inputTokens + response.usage.inputTokens,
    outputTokens: sum.outputTokens + response.usage.outputTokens,
  }), { inputTokens: 0, outputTokens: 0 });
  return { result: { answers, warnings }, usage };
}
