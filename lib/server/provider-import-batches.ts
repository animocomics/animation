import type { AnswerKeyImportResult } from "./answer-key-import-schema";
import type { QuestionImportResult } from "./question-import-schema";
import type { ProviderFileManifestEntry } from "./provider-file-batches";

export type ImportProviderResponse<T> = {
  result: T;
  usage: { inputTokens: number; outputTokens: number };
};

/** Keep only files whose teacher-selected role includes a key; preserve order and source identity. */
export function selectAnswerKeySources<T extends { data: string; name: string }>(
  files: T[],
  manifest: ProviderFileManifestEntry[],
  sourceKinds: ReadonlyArray<"questions" | "answers" | "combined">,
): { files: T[]; manifest: ProviderFileManifestEntry[] } {
  if (files.length !== manifest.length) throw new Error("Prepared file count did not match the answer-key manifest.");
  const selectedFiles: T[] = [];
  const selectedManifest: ProviderFileManifestEntry[] = [];
  for (const [index, file] of files.entries()) {
    const sourceIndex = manifest[index].sourceFile - 1;
    const kind = sourceKinds[sourceIndex];
    if (!kind) throw new Error(`Answer-key manifest refers to missing source ${manifest[index].sourceFile}.`);
    if (kind === "questions") continue;
    selectedFiles.push(file);
    selectedManifest.push({ ...manifest[index], file: selectedFiles.length });
  }
  return { files: selectedFiles, manifest: selectedManifest };
}

/** Combine partial question reads; the ordinary validator deduplicates only after checking each row. */
export function mergeQuestionProviderResponses(
  responses: Array<ImportProviderResponse<QuestionImportResult>>,
  imageCount: number,
): ImportProviderResponse<QuestionImportResult> {
  const warnings = [...new Set(responses.flatMap((response) => response.result.warnings))];
  if (responses.length > 1) {
    warnings.push(`همهٔ ${imageCount} تصویر به‌ترتیب در ${responses.length} درخواست ارسال شدند تا سقف تصویر هر درخواست رعایت شود؛ تعداد سؤال‌های پیش‌نویس را با همهٔ صفحه‌های PDF تطبیق دهید.`);
  }
  const expectedQuestionCount = responses.length === 1 ? responses[0]?.result.expectedQuestionCount : undefined;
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
        complete: false,
        issues: ["دو دستهٔ تصویر برای این شماره پاسخ‌های متفاوت نشان دادند؛ کلید باید با برگهٔ اصلی بررسی شود."],
      };
    }

    const mostInformative = [...entries].sort((left, right) =>
      (right.answer.trim().length + right.selectedOptions.length * 20) -
      (left.answer.trim().length + left.selectedOptions.length * 20),
    )[0];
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
