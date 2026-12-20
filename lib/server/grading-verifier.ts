import type { ModelResult } from "./grading-schema";
import type { GradingResult, ProviderId } from "../types";

export type GradingVerifierConfig = {
  provider: ProviderId;
  model: string;
  apiKey: string;
};

/**
 * Keep the configured model as the default verifier. In particular, never silently move a
 * cost-conscious Gemma run to a potentially paid model. A server operator may explicitly opt into
 * another vision-capable model ID on the same provider/key; no client-supplied credential is used.
 */
export function selectGradingVerifier(
  primary: GradingVerifierConfig,
  env: NodeJS.ProcessEnv = process.env,
): GradingVerifierConfig {
  const configured = String(env.NOMREH_GRADING_VERIFIER_MODEL || "").trim();
  const model = configured || primary.model;
  return model === primary.model ? primary : { ...primary, model };
}

/** An explicitly configured different model audits every question in precise mode; otherwise stay selective. */
export function shouldAuditWholeSheet(mode: "fast" | "balanced" | "precise", primaryModel: string, verifierModel: string): boolean {
  return mode === "precise" && Boolean(verifierModel.trim()) && verifierModel !== primaryModel;
}

/** Which results justify the cost of a second provider call in each grading mode. */
export function shouldRunGradingAudit(
  mode: "fast" | "balanced" | "precise",
  result: Pick<GradingResult, "questions" | "flags">,
  auditAll = false,
): boolean {
  if (auditAll) return true;
  if (mode === "precise") {
    const hasQuestionToReview = result.questions.some((question) => question.needsReview);
    const hasMaterialRunIssue = result.flags.some((flag) => flag.severity !== "info" && flag.type !== "low_quality");
    return hasQuestionToReview || hasMaterialRunIssue;
  }
  return mode === "balanced" && result.flags.some((flag) => flag.severity === "critical");
}

/**
 * Questions to re-read. A document-wide issue (for example a missing page or a near-pass total)
 * affects the whole sheet. Otherwise, spend the verification call only on the flagged questions.
 */
export function gradingAuditQuestionIds(
  result: Pick<GradingResult, "questions" | "flags">,
  allQuestionIds: string[],
  auditAll = false,
): string[] {
  if (auditAll) return [...allQuestionIds];

  const targeted = new Set(result.questions.filter((question) => question.needsReview).map((question) => question.questionId));
  for (const flag of result.flags) if (flag.questionId) targeted.add(flag.questionId);
  // A global low-quality-page warning is useful to the teacher but a second crop cannot create
  // missing source pixels. It must not fan one flagged answer out into a full-booklet audit.
  const hasDocumentWideFlag = result.flags.some((flag) => !flag.questionId && flag.severity !== "info" && flag.type !== "low_quality");
  if (hasDocumentWideFlag || targeted.size === 0) return [...allQuestionIds];
  return allQuestionIds.filter((questionId) => targeted.has(questionId));
}

/**
 * A verifier has not completed its review just because it emitted a question ID. A salvaged,
 * partially truncated JSON response can contain an empty placeholder, and a rubric answer without
 * every requested criterion cannot substantiate the score. Explicitly identifying an empty or
 * illegible answer is complete (but still requires teacher review); an all-empty placeholder is not.
 */
export function gradingAuditMissingQuestionIds(
  requestedQuestionIds: string[],
  auditResults: Array<Pick<ModelResult, "questions">>,
  expectedCriteriaByQuestionId: Record<string, string[]> = {},
  criteriaCompletedByServer: string[] = [],
): string[] {
  const completed = new Set<string>();
  const requested = new Set(requestedQuestionIds);
  const serverCompletedCriteria = new Set(criteriaCompletedByServer);

  for (const result of auditResults) {
    for (const question of result.questions) {
      if (!requested.has(question.questionId)) continue;
      const expectedCriteria = expectedCriteriaByQuestionId[question.questionId] ?? [];
      const criterionIds = question.criteria.map((criterion) => criterion.criterionId);
      const uniqueCriterionIds = new Set(criterionIds);
      const criteriaComplete = serverCompletedCriteria.has(question.questionId)
        || (expectedCriteria.length === criterionIds.length
          && expectedCriteria.every((criterionId) => uniqueCriterionIds.has(criterionId))
          && uniqueCriterionIds.size === criterionIds.length);
      // `needsReview: true` alone is not an answer: a truncated JSON placeholder can carry that
      // boolean without saying what the model saw. A blank/illegible response must include an
      // actual reason or flag before it counts as a completed second look.
      const hasJudgment = Boolean(
        question.transcript.trim()
        || question.extractedAnswer.trim()
        || question.rationale.trim()
        || question.evidence.excerpt.trim()
        || question.criteria.length
        || question.flags.length,
      );
      if (criteriaComplete && hasJudgment) completed.add(question.questionId);
    }
  }

  return requestedQuestionIds.filter((questionId) => !completed.has(questionId));
}

function comparableReading(value: string): string {
  // Preserve punctuation and mathematical operators: 1/2, 1-2, and 12 are not interchangeable.
  return String(value || "").normalize("NFC").replace(/\s+/g, " ").trim();
}

/**
 * Question IDs where a second pass materially disagreed with the first. These are not silently
 * treated as settled: the second pass's proposed result can be shown, but the teacher is asked to
 * resolve the disagreement before approval.
 */
export function verificationDisagreementQuestionIds(
  initial: Pick<GradingResult, "questions">,
  verified: Pick<GradingResult, "questions">,
  comparedQuestionIds?: string[],
): string[] {
  const initialById = new Map(initial.questions.map((question) => [question.questionId, question]));
  const verifiedById = new Map(verified.questions.map((question) => [question.questionId, question]));
  const ids = comparedQuestionIds ?? [...new Set([...initialById.keys(), ...verifiedById.keys()])];

  return ids.filter((id) => {
    const first = initialById.get(id);
    const second = verifiedById.get(id);
    if (!first || !second) return true;
    if (Math.abs(first.score - second.score) > 0.001) return true;
    if (first.needsReview !== second.needsReview) return true;
    if ((first.evidence.fileIndex ?? null) !== (second.evidence.fileIndex ?? null)) return true;
    if (first.evidence.page !== second.evidence.page) return true;
    if (comparableReading(first.transcript) !== comparableReading(second.transcript)) return true;
    if (comparableReading(first.extractedAnswer) !== comparableReading(second.extractedAnswer)) return true;

    const firstCriteria = new Map(first.criteria.map((criterion) => [criterion.criterionId, criterion.score]));
    const secondCriteria = new Map(second.criteria.map((criterion) => [criterion.criterionId, criterion.score]));
    if (first.criteria.length !== firstCriteria.size || second.criteria.length !== secondCriteria.size) return true;
    if (firstCriteria.size !== secondCriteria.size) return true;
    for (const [criterionId, score] of firstCriteria) {
      const verifiedScore = secondCriteria.get(criterionId);
      if (verifiedScore === undefined || Math.abs(score - verifiedScore) > 0.001) return true;
    }
    return false;
  });
}
