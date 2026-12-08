import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { createId } from "@/lib/server/ids";
import { readUserFile } from "@/lib/server/file-storage";
import { gradeRequestSchema } from "@/lib/server/grading-schema";
import { MAX_FILE_SIZE_BYTES } from "@/lib/file-constraints";
import { failImportJob, finishImportJob, setImportStep, startImportJob } from "@/lib/server/import-jobs";
import { mergeVerifiedResult, normalizeGradingResult } from "@/lib/server/normalize";
import { prepareProviderFiles } from "@/lib/server/pdf-vision";
import { getProviderConfig } from "@/lib/server/provider-config";
import { providerByteLimit as providerSizeLimit } from "@/lib/server/provider-traits";
import { buildGradingPrompt, callProvider, ProviderError, salvageGradingAnswer } from "@/lib/server/providers";
import { callBudget, estimateTextTokens, mergeGradingResults, planGradingCalls } from "@/lib/server/context-budget";
import { loadWorkspace } from "@/lib/server/workspace-store";
import type { AuthUser, GradeApiRequest, GradingResult, ProviderId } from "@/lib/types";
import { providerErrorHttpStatus } from "@/lib/error-message";
import { isAdminRole, teacherSafeError } from "@/lib/server/teacher-safe-error";
import { candidateWords, checkReading, readSamples, storeStats } from "@/lib/server/handwriting-kb";
import { applyFixes, buildReviewPrompt, findUnknownWords, judgeFixes, suggestFor, type ReadingFix } from "@/lib/server/reading-review";
import { loadLexicon, normaliseWord } from "@/lib/server/lexicon";
import { judgeImageQuality } from "@/lib/server/image-quality";
import { measurePageQuality } from "@/lib/server/page-quality";
import { historyEvidence, saveReading, wordsOf } from "@/lib/server/reading-history";
import { learnWord } from "@/lib/server/vocabulary";
import { isConfirmable, type Evidence } from "@/lib/server/reading-review";

export const runtime = "nodejs";

/**
 * A stand-in for the model, for testing the pipeline without a key or a network.
 *
 * The route is the same one the product uses; only the last hop changes. `NOMREH_GRADE_STANDIN`
 * names a base URL (plain HTTP on this machine only, exactly like the local Kaya egress rule), and
 * the grading prompt is posted there instead of to the provider. The answer must be in the shape
 * `normalizeGradingResult` already validates, so nothing downstream is bypassed: the same
 * normalisation, the same quality gate, the same flags, the same storage.
 *
 * It exists because "does upload → read → score → report work" is a question about this platform,
 * not about a vendor's uptime; it should be answerable on a machine with no key.
 */
const GRADING_STANDIN = (() => {
  const raw = String(process.env.NOMREH_GRADE_STANDIN || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  try {
    const url = new URL(raw);
    const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    if (url.protocol !== "http:" || !local) return "";
  } catch {
    return "";
  }
  return raw;
})();
/* One line at start-up, because "is the stand-in actually compiled in?" cannot be answered from
 * outside the running server — and an environment variable that silently did not arrive looks
 * exactly like an unconfigured provider. */
if (process.env.NOMREH_GRADE_STANDIN) {
  console.log(
    GRADING_STANDIN
      ? `grade stand-in: ${GRADING_STANDIN}`
      : `grade stand-in ignored: ${process.env.NOMREH_GRADE_STANDIN} is not a plain-HTTP address on this machine`,
  );
}

/**
 * Which model reviews the reading.
 *
 * Same key, same endpoint; a different model only. Setting `NOMREH_REVIEW_MODEL` lets the
 * operator point this at the free text tier — the reading still needs a model that sees, but the
 * vocabulary pass does not, and that is the cheapest split available on one key. When it is
 * unset, the reading model does both, exactly as before.
 */
async function reviewConfig(base: { provider: ProviderId; model: string; apiKey: string }): Promise<{ provider: ProviderId; model: string; apiKey: string }> {
  const reviewModel = String(process.env.NOMREH_REVIEW_MODEL || "").trim();
  if (!reviewModel || reviewModel === base.model) return base;
  // A different model may live on a different provider, so its own key may be needed.
  const wantsOther = String(process.env.NOMREH_REVIEW_PROVIDER || "").trim() as ProviderId;
  if (wantsOther && wantsOther !== base.provider) {
    try {
      const stored = await import("@/lib/server/provider-config").then((module) => module.getProviderConfig());
      if (stored.provider === wantsOther) return { provider: wantsOther, model: reviewModel, apiKey: stored.apiKey };
    } catch {
      // No second configuration stored: fall back to the key that already works.
    }
  }
  return { provider: base.provider, model: reviewModel, apiKey: base.apiKey };
}

export const maxDuration = 300;

// One grading job per submission at a time. A double-click used to start a second
// full run: another PDF conversion plus another provider call for every page.
// Combined with retries that is how one operator generated thousands of outbound
// requests, and the hosting provider then blocked the whole subscription's egress.
const gradingGlobal = globalThis as typeof globalThis & { __nomrehGradingInFlight?: Set<string> };
const gradingInFlight = gradingGlobal.__nomrehGradingInFlight || new Set<string>();
gradingGlobal.__nomrehGradingInFlight = gradingInFlight;

type GradeFileInput = {
  name?: string;
  type?: "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
  data?: string;
  storedId?: string;
};

async function resolveGradeFiles(userId: string, files: GradeFileInput[]): Promise<GradeApiRequest["files"]> {
  const resolved: GradeApiRequest["files"] = [];
  for (const file of files) {
    if (file.data && file.name && file.type) {
      if (Buffer.byteLength(file.data, "base64") > MAX_FILE_SIZE_BYTES) throw new ProviderError(`فایل «${file.name}» بزرگ‌تر از ۱۰۰ مگابایت است.`, 413);
      resolved.push({ name: file.name, type: file.type, data: file.data });
      continue;
    }
    if (!file.storedId) throw new Error("شناسهٔ یکی از فایل‌ها مشخص نیست.");
    const stored = await readUserFile(userId, file.storedId);
    if (!stored) throw new Error("یکی از فایل‌های برگه روی سرور پیدا نشد؛ دوباره بارگذاری کنید.");
    if (stored.data.length > MAX_FILE_SIZE_BYTES) throw new ProviderError(`فایل «${stored.name}» بزرگ‌تر از ۱۰۰ مگابایت است.`, 413);
    resolved.push({ name: stored.name, type: stored.type, data: stored.data.toString("base64") });
  }
  return resolved;
}

/**
 * Posts a grading prompt to the stand-in and returns the same shape `callProvider` returns.
 *
 * Deliberately strict: a stand-in that answers with something else is an error, not a quietly
 * empty result. Silently accepting a broken reply is how a pipeline test starts passing for the
 * wrong reason.
 */
async function callStandin(
  baseUrl: string,
  prompt: string,
  files: { name: string; type: string; data: string }[],
): Promise<{ result: Parameters<typeof normalizeGradingResult>[0]; usage: { inputTokens: number; outputTokens: number }; truncated?: { savedQuestions: number } }> {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer standin" },
    body: JSON.stringify({
      model: "nomreh-standin",
      messages: [
        { role: "system", content: prompt },
        ...files.map((file) => ({
          role: "user" as const,
          content: [{ type: "image_url", image_url: { url: `data:${file.type};base64,${file.data}` } }],
        })),
      ],
    }),
  });
  if (!response.ok) throw new ProviderError(`stand-in answered ${response.status}`, 502);
  const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new ProviderError("stand-in answered without content", 502);
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    /* A stand-in asked to cut its answer is how the truncation path is tested without a vendor: the
     * salvage is the product's own, not a special case for the test. */
    const salvaged = salvageGradingAnswer(content);
    if (!salvaged) throw new ProviderError(`stand-in answered with something that is not JSON (${content.length} chars)`, 502);
    return {
      result: salvaged.result,
      usage: { inputTokens: payload.usage?.prompt_tokens ?? 0, outputTokens: payload.usage?.completion_tokens ?? 0 },
      truncated: { savedQuestions: salvaged.saved },
    };
  }
  return {
    result: parsed as Parameters<typeof normalizeGradingResult>[0],
    usage: { inputTokens: payload.usage?.prompt_tokens ?? 0, outputTokens: payload.usage?.completion_tokens ?? 0 },
  };
}

/**
 * How long the last grading call took, in seconds.
 *
 * Kept on the process, not in the request, because it is a measurement of *this host talking to this
 * vendor* and it stays true across sheets. It is only used to predict whether a planned run fits the
 * operator's wall clock; with no measurement yet the plan does not trim anything, which is the safe
 * direction — a run that has never happened cannot be known to be too slow.
 */
const timingGlobal = globalThis as typeof globalThis & { __nomrehCallSeconds?: number };
function lastCallSeconds(): number {
  return timingGlobal.__nomrehCallSeconds && timingGlobal.__nomrehCallSeconds > 0 ? timingGlobal.__nomrehCallSeconds : 0;
}
function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < Math.max(1, size) && at < items.length; at += Math.max(1, size)) out.push(items.slice(at, at + Math.max(1, size)));
  return out;
}

function noteCallSeconds(seconds: number): void {
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  /* A slow average would trim every future run; recent behaviour is the better predictor. */
  const previous = lastCallSeconds();
  timingGlobal.__nomrehCallSeconds = previous ? Math.round((previous * 0.6 + seconds * 0.4) * 10) / 10 : seconds;
}

export async function POST(request: Request) {
  let user: AuthUser | undefined;
  let input: GradeApiRequest | undefined;
  let config: { provider: ProviderId; model: string; apiKey: string } | undefined;
  let jobId: string | undefined;
  const startedAt = Date.now();

  const recordJob = async (status: "succeeded" | "failed", usage = { inputTokens: 0, outputTokens: 0 }, error?: string) => {
    if (!user || !config) return;
    const now = new Date().toISOString();
    const db = (await import("@/lib/server/db")).getDb();
    if (!jobId) {
      jobId = createId("job");
      const values = [jobId, user.id, input?.submissionId || null, config.provider, config.model, status, usage.inputTokens, usage.outputTokens, Date.now() - startedAt, error?.slice(0, 500) || null, now];
      const sql = `INSERT INTO ai_jobs (id, user_id, submission_id, provider, model, status, input_tokens, output_tokens, latency_ms, error, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
      db.prepare(sql).run(...values);
    } else {
      const values = [status, usage.inputTokens, usage.outputTokens, Date.now() - startedAt, error?.slice(0, 500) || null, jobId];
      const sql = "UPDATE ai_jobs SET status=?, input_tokens=?, output_tokens=?, latency_ms=?, error=? WHERE id=?";
      db.prepare(sql).run(...values);
    }
  };

  try {
    user = await requireWorkspaceUser();
    const parsed = gradeRequestSchema.parse(await request.json());
    const workspace = (await loadWorkspace(user.id)).data;
    const ownedExam = workspace?.exams.find((exam) => exam.id === parsed.examId);
    if (!ownedExam) {
      return NextResponse.json({ error: "این آزمون در فضای کاری شما پیدا نشد." }, { status: 403 });
    }
    if (ownedExam.questionsNeedReview) {
      return NextResponse.json({ error: "سؤال‌ها و کلید هنوز تأیید نشده‌اند. ابتدا پیش‌نویس را با برگهٔ اصلی مقایسه و در گام ۲ تأیید کنید." }, { status: 409 });
    }
    /* With a stand-in there is no provider to configure: that is the point of it. Everything after
     * this line is the product's own pipeline; only the last hop is replaced. */
    config = GRADING_STANDIN
      ? { provider: "openai" as ProviderId, model: "nomreh-standin", apiKey: "standin" }
      : await getProviderConfig();
    const jobKey = `${user.id}:${parsed.submissionId || parsed.examId}`;
    if (gradingInFlight.has(jobKey)) {
      return NextResponse.json(
        { error: "این برگه همین حالا در حال تصحیح است. تا پایان همان اجرا صبر کنید و دوباره نفرستید." },
        { status: 429 },
      );
    }
    gradingInFlight.add(jobKey);
    input = { ...parsed, files: await resolveGradeFiles(user.id, parsed.files) } as GradeApiRequest;
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof ProviderError) return NextResponse.json({ error: error.message }, { status: providerErrorHttpStatus(error.status) });
    const message = error instanceof Error && !("issues" in error) ? error.message : "اطلاعات آزمون یا فایل‌ها کامل و معتبر نیست. نوع فایل، حجم و بارم سؤال‌ها را بررسی کنید.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const approximateFileBytes = input.files.reduce((sum, file) => sum + Math.floor(file.data.length * 0.75), 0);
  const providerByteLimit = providerSizeLimit(config.provider);
  const hasPdf = input.files.some((file) => file.type === "application/pdf");
  if (approximateFileBytes > providerByteLimit && !hasPdf) {
    return NextResponse.json({ error: "حجم کل فایل‌های این دانش‌آموز برای یک درخواست زیاد است؛ فایل را فشرده یا برگه را به دسته‌های کوچک‌تر تقسیم کنید." }, { status: 413 });
  }
  // Grading is the longest call in the app: page preparation, one model call, and in
  // "precise" mode a second one. Holding the browser's POST open for all of that is
  // what made the host's proxy answer 504 before the model did. So the POST now starts
  // a job and returns; the browser polls a millisecond request until the score exists.
  const gradeKey = `grade:${input?.submissionId || input?.examId || ""}:${config?.provider || ""}:${config?.model || ""}`;
  const startedGrade = startImportJob(gradeKey, Date.now(), "grade");
  if (!startedGrade.created) {
    // The same submission is still being graded. Hand back the running job and do not
    // start a second one: a second run is a second bill for identical work.
    if (user) gradingInFlight.delete(`${user.id}:${(input as GradeApiRequest).submissionId || (input as GradeApiRequest).examId}`);
    return NextResponse.json(
      { jobId: startedGrade.job.id, status: "working", step: startedGrade.job.step, reused: true },
      { status: 202 },
    );
  }

  let usage = { inputTokens: 0, outputTokens: 0 };
  void (async () => {
  try {
    const providerFiles = await prepareProviderFiles(input.files, config.provider, { convertAllPdfs: approximateFileBytes > providerByteLimit });
    const preparedBytes = providerFiles.reduce((sum, file) => sum + Math.floor(file.data.length * 0.75), 0);
    if (preparedBytes > providerByteLimit) {
      throw new ProviderError("حجم تصاویر صفحات پس از آماده‌سازی برای مدل زیاد است؛ تعداد صفحات را کمتر یا PDF را به دسته‌های کوچک‌تر تقسیم کنید.", 413);
    }
    /*
     * Before a single token is spent: can this photograph be read at all?
     *
     * The measurement is the same line finder the importer uses, so this is not a separate
     * opinion — it is the number of pixels each line of handwriting will actually have. On the
     * operator's own pages the range was 85 px (readable with effort) to 25 px (guesses), and no
     * model closes that gap. The result is written to the job as a flag the teacher sees, and a
     * page below the floor is still sent — refusing outright would hide the readable parts — but
     * the reading is marked uncertain instead of being presented as settled.
     */
    let qualityNote = "";
    const flagsForQuality: Array<{ quality: ReturnType<typeof judgeImageQuality>; file: string }> = [];
    try {
      const measured = await measurePageQuality(input.files);
      if (measured) {
        const quality = judgeImageQuality(measured);
        qualityNote = quality.verdict;
        if (!quality.usable) {
          flagsForQuality.push({ quality, file: measured.file });
        }
      }
    } catch {
      // A photograph that cannot be decoded is handled by the model call itself; a quality check
      // that fails must never be the reason a sheet is not graded.
    }
    /*
     * A page too coarse to read is a flag on the result, not a refusal to grade: the readable lines
     * still count, and the teacher is told which page needs a better photograph. Silence here would
     * be the worst option — the marks would look as confident as on a sharp scan.
     */
    const qualityFlags = flagsForQuality.map(({ quality, file }) => ({
      id: `flag_quality_${randomUUID()}`,
      type: "ambiguous" as const,
      severity: "warning" as const,
      message: `کیفیت عکس «${file}» برای خواندن مطمئن کافی نیست: ${quality.verdict}`,
    }));
    /*
     * How many calls this sheet needs.
     *
     * One request that carries every page and asks for every question is the fastest case, and the
     * only case a small model can serve. A model with an 8k window cannot hold a seven-page PDF, and
     * a model with a 2k output budget cannot answer twelve questions in one reply — it truncates at
     * question five, and the run looks like a bad model instead of a request that was too big.
     *
     * So the work is planned: pages are grouped to fit the input window, questions are grouped to fit
     * the output budget, and the answers are merged. Nothing about a question's mark depends on the
     * other questions, which is what makes the merge safe. With no limits configured this is exactly
     * one call, as before.
     */
    const budget = callBudget(process.env, config.provider);
    const basePrompt = buildGradingPrompt(input);
    const promptTokens = estimateTextTokens(basePrompt);
    /* How long one call has taken so far, for the deadline arithmetic: an unknown duration must not
     * be guessed, so the first run simply has no prediction and the plan does not trim. */
    const callSeconds = lastCallSeconds();
    const plan = planGradingCalls({
      promptTokens,
      fileTokens: providerFiles.map(() => budget.imageTokens),
      questions: input.exam.questions,
      budget,
      callSeconds,
    });
    if (plan.oversize) throw new ProviderError(plan.notes[plan.notes.length - 1], 413);
    for (const note of plan.notes) console.log(`grade plan: ${note}`);

    if (plan.groups.length === 1) setImportStep(startedGrade.job.id, "در حال خواندن برگهٔ دانش‌آموز");
    else setImportStep(startedGrade.job.id, `در حال خواندن برگه در ${plan.groups.length} مرحله (مدل کوچک‌تر از برگه است)`);

    /* The same results the normaliser saw, kept for the second pass: `mergeVerifiedResult` compares
     * raw model answers, and giving it normalised ones would compare two different shapes. */
    const rawResults: Array<Parameters<typeof mergeVerifiedResult>[0]> = [];
    /*
     * One call to the model, timed, throttled and made to fit the answer budget.
     *
     * The three things this adds are the three ways a planned run fails on a real vendor:
     *
     *  - an answer cut off by the output limit comes back missing its last questions, and asking
     *    again for all of them is how a small model is asked to fail twice. `truncated` says so, and
     *    the missing questions are asked for once more, with the answers so far attached;
     *  - a free tier answers 429 to a burst, so the calls are spaced by `intervalMs`;
     *  - the run is timed, so the operator's own wall clock can shape the plan instead of a proxy
     *    killing the request in the middle of it.
     */
    const ask = async (
      group: { files: number[]; questionIds: string[] },
      previous?: Parameters<typeof normalizeGradingResult>[0] | null,
      options: { mode?: "audit" | "continue"; settled?: string[] } = {},
    ) => {
      const files = group.files.map((fileIndex) => providerFiles[fileIndex]);
      const whole = group.questionIds.length === input.exam.questions.length && !previous;
      const prompt = whole
        ? buildGradingPrompt(input)
        : previous
          ? buildGradingPrompt(input, previous as Parameters<typeof buildGradingPrompt>[1], group.questionIds, options.mode ?? "audit", options.settled)
          : buildGradingPrompt(input, undefined, group.questionIds);
      const startedAt = Date.now();
      const call = GRADING_STANDIN
        ? await callStandin(GRADING_STANDIN, prompt, files)
        : await callProvider({ ...config, prompt, files });
      noteCallSeconds((Date.now() - startedAt) / 1000);
      usage.inputTokens += call.usage.inputTokens;
      usage.outputTokens += call.usage.outputTokens;
      return call;
    };

    const calls: Array<{ result: Parameters<typeof normalizeGradingResult>[0]; usage: { inputTokens: number; outputTokens: number } }> = [];
    /* Which questions each call was actually asked. A call is graded against its own scope, never
     * against the whole sheet: the normaliser flags a question that is missing from an answer, and a
     * split call is missing every question it was not asked — nine "the model returned nothing" flags
     * for nine questions that were each answered by a different call. */
    const callScopes: string[][] = [];
    /* Questions already answered, and the answers, for the sequential continuation. A cut answer is
     * continued with the page it was cut on, not with the whole sheet. */
    type RawQuestion = Parameters<typeof normalizeGradingResult>[0]["questions"][number];
    const answered = new Map<string, RawQuestion>();
    let partial: Parameters<typeof normalizeGradingResult>[0] | null = null;
    const collect = (result: Parameters<typeof normalizeGradingResult>[0]) => {
      for (const question of result.questions) {
        if (!question.transcript.trim()) continue;
        const existing = answered.get(question.questionId);
        if (!existing || question.confidence > existing.confidence) answered.set(question.questionId, question);
      }
      partial = { ...result, questions: [...answered.values()] };
    };
    let lastGroup: number | null = null;
    /* Which call starts each group's answers, so the audit can find that group's whole draft even
     * when the first pass needed a continuation call. */
    const groupStarts: number[] = [];
    for (const [index, group] of plan.groups.entries()) {
      if (plan.groups.length > 1) {
        setImportStep(startedGrade.job.id, `در حال خواندن بخش ${index + 1} از ${plan.groups.length}`);
        if (budget.intervalMs > 0 && lastGroup === index - 1 && index > 0) await new Promise((resolve) => setTimeout(resolve, budget.intervalMs));
      }
      lastGroup = index;
      groupStarts[index] = calls.length;
      const call = await ask(group, partial, { mode: "continue", settled: [...answered.keys()] });
      calls.push(call);
      callScopes.push(group.questionIds);
      rawResults.push(call.result);
      collect(call.result);
    }

    /*
     * A cut answer is finished, one question group at a time.
     *
     * The output budget is per call, and a model that cannot fit nine questions in one answer still
     * answers three well — asking it for all nine again would fail the same way and cost the same
     * money. So the questions it did not reach are grouped by the same budget and asked for in as
     * many calls as that takes, each one told what has already been answered. This is the whole
     * difference between a small output budget being usable and being fatal.
     *
     * Bounded, deliberately: the run may not grow past the call cap already agreed, and every
     * question that is still unanswered when the allowance runs out is named for the teacher.
     */
    const truncatedQuestions = new Set<string>();
    const allowance = Math.max(0, budget.maxCalls - calls.length);
    if (budget.outputTokens > 0 && allowance > 0) {
      const perCall = Math.max(1, Math.floor(budget.outputTokens / Math.max(1, budget.questionTokens)));
      for (const [index, group] of plan.groups.entries()) {
        const to = index + 1 < plan.groups.length ? groupStarts[index + 1] : rawResults.length;
        const reached = new Set(rawResults.slice(groupStarts[index] || 0, to).flatMap((result) => result.questions.map((question) => question.questionId)));
        const missing = group.questionIds.filter((id) => !reached.has(id));
        if (!missing.length) continue;
        for (const questionId of missing) truncatedQuestions.add(questionId);
        for (const part of chunk(missing, perCall)) {
          if (calls.length >= budget.maxCalls) break;
          setImportStep(startedGrade.job.id, `پاسخ مدل بریده شد؛ ${missing.length} سؤال باقی‌مانده در ${Math.ceil(missing.length / perCall)} مرحله پرسیده می‌شود`);
          if (budget.intervalMs > 0) await new Promise((resolve) => setTimeout(resolve, budget.intervalMs));
          const followUp = await ask({ files: group.files, questionIds: part }, partial, {
            mode: "continue",
            settled: [...new Set([...reached, ...answered.keys()])],
          });
          calls.push(followUp);
          callScopes.push(part);
          rawResults.push(followUp.result);
          collect(followUp.result);
          for (const question of followUp.result.questions) if (question.transcript.trim()) truncatedQuestions.delete(question.questionId);
        }
      }
    }

    /* Normalise each answer against the same request, then merge. Normalising first means a partial
     * call cannot quietly zero the questions it did not answer: it never sees them. A question that
     * appears in two answers (a page split) is merged by evidence, and a genuine disagreement becomes
     * a flag rather than a silent choice. */
    const normalised = calls.map((call, index) => {
      const scope = new Set(callScopes[index] || input.exam.questions.map((question) => question.id));
      /* `passScore: 0` because a part-sheet's total is not the sheet's total: a call that answered two
       * of nine questions could land near the pass mark by arithmetic alone and raise a
       * grade-boundary warning about a number nobody computed. The boundary is checked once, after
       * the merge, against the real total. */
      const narrowed: GradeApiRequest = {
        ...input,
        exam: { ...input.exam, passScore: 0, questions: input.exam.questions.filter((question) => scope.has(question.id)) },
      };
      return normalizeGradingResult(call.result, narrowed, config.provider, config.model, call.usage);
    });
    const mergeNotes: string[] = [];
    let normalized = mergeGradingResults(normalised, (questionId, kept, dropped) => {
      mergeNotes.push(`در دو تماس، نمرهٔ سؤال ${questionId} یکسان نبود (${kept} و ${dropped}) و ثابت نگه داشته شد؛ نیازمند بررسی معلم است.`);
    });
    /* The merged result is about the whole sheet again: the parts were narrowed to each call's own
     * questions, so the total has to be stated over the exam's own maximum. */
    {
      const maxScore = Math.round(input.exam.questions.reduce((sum, question) => sum + question.maxScore, 0) * 100) / 100;
      const nearPass = input.exam.passScore > 0 && Math.abs(normalized.totalScore - input.exam.passScore) <= 0.5;
      normalized = {
        ...normalized,
        maxScore,
        percentage: maxScore ? Math.round((normalized.totalScore / maxScore) * 1000) / 10 : 0,
        flags: nearPass && !normalized.flags.some((flag) => flag.type === "grade_boundary")
          ? [{
            id: `flag_${randomUUID()}`,
            type: "grade_boundary" as const,
            severity: "warning" as const,
            message: "نمرهٔ کل نزدیک مرز قبولی است؛ پیش از نهایی‌کردن برگه را بازبینی کنید.",
          }, ...normalized.flags]
          : normalized.flags,
      };
    }
    /* A merged run describes the whole sheet, not the first call: the model's own summary covered
     * only the questions and pages that call saw. */
    if (calls.length > 1) {
      normalized = {
        ...normalized,
        summary: `${normalized.summary} (این برگه بزرگ‌تر از یک تماس بود؛ در ${calls.length} مرحله خوانده و یکجا جمع شد.)`,
      };
    }
    if (truncatedQuestions.size) {
      const numbers = [...truncatedQuestions]
        .map((id) => input!.exam.questions.find((question) => question.id === id)?.number)
        .filter((number): number is number => typeof number === "number");
      normalized = {
        ...normalized,
        flags: [
          {
            id: `flag_${randomUUID()}`,
            type: "other" as const,
            severity: "critical" as const,
            message: `پاسخ مدل برای ${truncatedQuestions.size} سؤال (${numbers.slice(0, 8).join("، ")}${numbers.length > 8 ? " و بقیه" : ""}) حتی با پرسیدن دوباره کامل نشد؛ سقف پاسخ مدل از این بیشتر اجازه نمی‌دهد. نمرهٔ آن‌ها صفر ثبت شده ولی صفر واقعی نیست — سقف پاسخ مدل را در تنظیمات اتصال بالا ببرید یا مدلی با سقف بالاتر انتخاب کنید.`,
          },
          ...normalized.flags,
        ],
      };
    }
    if (mergeNotes.length) {
      normalized = {
        ...normalized,
        flags: [
          ...normalized.flags,
          ...mergeNotes.map((message) => ({
            id: `flag_${randomUUID()}`,
            type: "ambiguous" as const,
            severity: "warning" as const,
            message,
          })),
        ],
      };
    }
    /*
     * Questions the plan could not reach, said out loud.
     *
     * A deadline can end the run before every group is done, and the normaliser gives an unanswered
     * question a zero. Left alone that is a wrong mark presented as a mark: a student who wrote a
     * correct answer to question nine gets zero for it because the operator's time ran out. The flag
     * makes it the teacher's job to finish it, and the zero is never final.
     */
    if (plan.uncovered.length) {
      const numbers = plan.uncovered
        .map((id) => input!.exam.questions.find((question) => question.id === id)?.number)
        .filter((number): number is number => typeof number === "number");
      normalized = {
        ...normalized,
        flags: [
          {
            id: `flag_${randomUUID()}`,
            type: "other" as const,
            severity: "critical" as const,
            message: `${plan.uncovered.length} سؤال در این اجرا تصحیح نشد (${numbers.slice(0, 8).join("، ")}${numbers.length > 8 ? " و بقیه" : ""}) چون اجرا به سقف زمانی رسید. نمرهٔ آن‌ها صفر ثبت شده ولی صفر واقعی نیست؛ همان برگه را با مدلی با پنجرهٔ بزرگ‌تر یا دستهٔ کوچک‌تر دوباره بفرستید یا همان سؤال‌ها را دستی بررسی کنید.`,
          },
          ...normalized.flags,
        ],
      };
    }
    if (qualityFlags.length) normalized = { ...normalized, flags: [...qualityFlags, ...normalized.flags] };

    /*
     * The first pass's own notes, kept so the audit cannot delete them.
     *
     * The audit re-normalises a merged draft, and a flag is only as alive as the question it is
     * attached to: a merge can replace a question object, and the note explaining the split or the
     * disagreement goes with it. Those notes are about the *run*, not about one question, so they are
     * re-attached after the audit and never regenerated from the audit's own view.
     */
    const runNotes = normalized.flags.filter((flag) => flag.severity !== "info").map((flag) => ({ ...flag }));

    const shouldVerify = input.exam.settings.gradingMode === "precise"
      ? normalized.flags.length > 0 || normalized.questions.some((question) => question.needsReview)
      : input.exam.settings.gradingMode === "balanced"
        ? normalized.flags.some((flag) => flag.severity === "critical")
        : false;

    if (shouldVerify) {
      try {
        setImportStep(startedGrade.job.id, "در حال بازبینی دوم (حالت دقیق)");
        /* The audit follows the same plan as the first pass: the same groups, the same pages, the
         * same subset of questions. A second pass that asked for more than the first could not fit
         * on the model that needed splitting in the first place. */
        /* The audit asks about the same groups, and a group that needed a continuation in the first
         * pass is audited with everything that pass answered: re-splitting here would audit an answer
         * that is not the answer being checked. */
        const auditResults: Array<Parameters<typeof mergeVerifiedResult>[0]> = [];
        for (const [index, group] of plan.groups.entries()) {
          if (plan.groups.length > 1) setImportStep(startedGrade.job.id, `بازبینی دوم، بخش ${index + 1} از ${plan.groups.length}`);
          if (index > 0 && budget.intervalMs > 0) await new Promise((resolve) => setTimeout(resolve, budget.intervalMs));
          const from = groupStarts[index];
          const to = index + 1 < plan.groups.length ? groupStarts[index + 1] : rawResults.length;
          const answeredHere = new Map<string, RawQuestion>();
          for (const result of rawResults.slice(from, to)) {
            for (const question of result.questions) {
              if (!question.transcript.trim()) continue;
              const existing = answeredHere.get(question.questionId);
              if (!existing || question.confidence > existing.confidence) answeredHere.set(question.questionId, question);
            }
          }
          const draftOf = { ...rawResults[from], questions: [...answeredHere.values()] };
          /*
           * The audit is asked about the questions that group actually answered, not about the
           * group's whole planned list. A group whose tail was dropped for time never saw those
           * questions; asking the audit about them is how an "unanswered" verdict, produced by the
           * audit's own blind spot, replaced a real first-pass answer.
           */
          const auditGroup = { files: group.files, questionIds: [...answeredHere.keys()] };
          if (!auditGroup.questionIds.length) continue;
          const call = await ask(auditGroup, draftOf as Parameters<typeof normalizeGradingResult>[0]);
          auditResults.push(call.result);
        }
        /*
         * The audit's answer, merged question by question, never wholesale.
         *
         * `mergeVerifiedResult` returns the whole audit result, including its own `questions` array —
         * and that array only contains the questions the audit was shown. Starting the join from the
         * first group therefore lost every later group's questions, which the final normalisation
         * then reported as "the model returned nothing" for eight questions that were answered.
         *
         * So the base is the **whole** first pass, deduplicated by question id, and each audit answer
         * is laid over it. A blank audit answer never replaces a real first-pass answer, and a
         * question nobody re-read keeps what the first pass said about it.
         */
        const answered = (value: { transcript?: string }) => Boolean(String(value.transcript || "").trim());
        const baseById = new Map<string, RawQuestion>();
        for (const result of rawResults) {
          for (const question of result.questions) {
            const existing = baseById.get(question.questionId);
            if (!existing) {
              baseById.set(question.questionId, question);
              continue;
            }
            if (!answered(existing) && answered(question)) baseById.set(question.questionId, question);
            else if (question.confidence > existing.confidence) baseById.set(question.questionId, question);
          }
        }
        for (const audit of auditResults) {
          /* An audit only speaks about the questions it was asked; anything else in its answer is a
           * verdict on a page it was not shown. What matters here is the opposite direction: a
           * question the audit leaves out keeps the first pass's answer, it does not become empty. */
          for (const question of audit.questions) {
            const existing = baseById.get(question.questionId);
            if (!existing) continue;
            if (answered(existing) && !answered(question)) continue;
            baseById.set(question.questionId, question);
          }
        }
        const dedupedFlags = [...rawResults.flatMap((result) => result.flags), ...auditResults.flatMap((result) => result.flags)]
          .filter((flag, index, all) => all.findIndex((candidate) => candidate.type === flag.type && candidate.questionId === flag.questionId && candidate.page === flag.page) === index);
        const merged: Parameters<typeof mergeVerifiedResult>[0] = {
          ...rawResults[0],
          questions: [...baseById.values()],
          flags: dedupedFlags,
        };
        const verified = normalizeGradingResult(merged, input, config.provider, config.model, usage, "verified");
        const changed = verified.totalScore !== normalized.totalScore || verified.questions.some((question, index) => question.score !== normalized.questions[index]?.score);
        verified.verification = changed ? "corrected" : "verified";
        normalized = verified;
        /* What the run itself said — a cut plan, a disagreeing merge, an unread question — survives
         * the audit. Otherwise the second pass is how a warning disappears from a sheet that deserved
         * it. */
        const present = new Set(normalized.flags.map((flag) => flag.message));
        const missing = runNotes.filter((flag) => !present.has(flag.message));
        if (missing.length) normalized = { ...normalized, flags: [...missing, ...normalized.flags] };
      } catch (error) {
        normalized = {
          ...normalized,
          verification: "failed",
          flags: [...normalized.flags, {
            id: `flag_${randomUUID()}`,
            type: "provider_error",
            severity: "warning",
            message: error instanceof Error ? `بازبینی دوم کامل نشد: ${error.message}` : "بازبینی دوم کامل نشد؛ نتیجهٔ اول نیازمند تأیید معلم است.",
          }],
        };
      }
    }

    /*
     * The knowledge base, used for what it can actually support.
     *
     * Step one is free: every word in the reading that the 100,807-word vocabulary does not
     * know is a misreading, a specialist term, or a name — and the list says which words to
     * look at without spending a token.
     *
     * Step two costs one call and is the point: those specific words are matched by shape
     * against the real handwriting in the base, the model is shown its own reading with those
     * candidates, and it decides. Only a word the model is sure about and the vocabulary
     * accepts replaces what it wrote; everything else is queued for the teacher with what was
     * suggested. No score changes here, and a form that quietly rewrote what a student wrote
     * would not be a grader.
     */
    try {
      const reading = normalized.questions.map((question) => ({ id: question.questionId, text: `${question.transcript} ${question.extractedAnswer}`.trim() }));
      const issues = findUnknownWords(reading);
      if (issues.length) {
        const review = suggestFor(issues, readSamples());
        /*
         * The strongest evidence available, and it costs nothing: what this teacher's own
         * previous readings said. A word this teacher has written before in this exam is a word
         * this teacher writes; a shape that several words share is not.
         */
        let evidenceOf: (word: string) => Evidence = () => ({ shapeMatches: 0, previousReading: false, otherJob: false });
        const parsedInput = input as GradeApiRequest | undefined;
        if (user) {
          try {
            const history = await historyEvidence(user.id, parsedInput?.submissionId ?? null, parsedInput?.examId ?? null, review.unknown.map((issue) => issue.word));
            evidenceOf = (word: string): Evidence => {
              const found = history.get(normaliseWord(word));
              const issue = review.unknown.find((entry) => entry.word === normaliseWord(word));
              return {
                shapeMatches: issue?.evidence?.shapeMatches ?? 0,
                previousReading: found?.previousReading ?? false,
                otherJob: found?.otherJob ?? false,
              };
            };
            for (const issue of review.unknown) {
              const found = history.get(issue.word);
              if (!found) continue;
              issue.evidence = {
                shapeMatches: issue.evidence?.shapeMatches ?? 0,
                previousReading: found.previousReading,
                otherJob: found.otherJob,
              };
            }
          } catch {
            // No history is not a failure; the review proceeds on shape alone.
          }
        }
        let flags = [...normalized.flags];
        // A base with nothing to say about these shapes is still useful: it names them.
        const suggestedWords = review.unknown.flatMap((issue) => issue.candidates.map((candidate) => candidate.word));
        // The call is worth paying for when there is something to judge against: a shape the
        // base can compare, or a word this teacher's own readings already contain.
        const supported = review.unknown.filter((issue) => isConfirmable(issue.evidence ?? { shapeMatches: 0, previousReading: false, otherJob: false }));
        if (supported.length || (storeStats().samples > 0 && suggestedWords.length)) {
          setImportStep(startedGrade.job.id, "در حال بازبینی واژه‌ها با پایگاه دانش");
          try {
            /*
             * The review is language work, so it can run on a different model than the reading —
             * and should. A free text model (TokenRouter's DeepSeek free tier, for instance) does
             * this half for nothing while the seeing model does the expensive half. `files` is
             * deliberately empty: the reviewer has no image, and a prompt that pretends otherwise
             * is how a text model starts inventing what the ink says.
             */
            const reviewer = await reviewConfig(config);
            const reviewPrompt = buildReviewPrompt(reading, review.unknown);
            const call = GRADING_STANDIN
              ? await callStandin(GRADING_STANDIN, reviewPrompt, [])
              : await callProvider({ ...reviewer, task: "reading-review", prompt: reviewPrompt, files: [] });
            usage.inputTokens += call.usage.inputTokens;
            usage.outputTokens += call.usage.outputTokens;
            const fixes = Array.isArray((call.result as unknown as { fixes?: unknown }).fixes) ? ((call.result as unknown as { fixes: ReadingFix[] }).fixes) : [];
            const judged = judgeFixes(fixes, review.unknown, { evidence: evidenceOf });
            /*
             * A word the model stands behind goes into the base's own vocabulary — after two
             * different sheets, never after one. It therefore stops being reported as a
             * suspicious word, and the review gets quieter as the base learns the class.
             */
            const sheetKey = (input as GradeApiRequest | undefined)?.submissionId || startedGrade.job.id;
            for (const kept of judged.kept) {
              const evidence = evidenceOf(kept.from);
              if (!isConfirmable(evidence)) continue;
              try {
                learnWord({ word: kept.from, sheetKey, jobId: startedGrade.job.id, why: "مدل با نگاه به برگه گفت خوانش درست است" });
              } catch {
                // Learning is an improvement to the next review, not part of this one.
              }
            }
            if (judged.kept.length) {
              flags = [...flags, {
                id: `flag_${randomUUID()}`,
                type: "ambiguous",
                severity: "info",
                message: `این ${judged.kept.length} واژه در واژگان نبود ولی مدل با نگاه به برگه گفت خوانش درست است: ${judged.kept.slice(0, 4).map((fix) => `«${fix.from}»`).join("، ")}. خوانش تغییر نکرد.`,
              }];
            }
            if (judged.applied.length) {
              normalized = {
                ...normalized,
                questions: normalized.questions.map((question) => ({
                  ...question,
                  transcript: applyFixes(question.transcript, judged.applied),
                  extractedAnswer: applyFixes(question.extractedAnswer, judged.applied),
                })),
                flags: [
                  ...flags,
                  {
                    id: `flag_${randomUUID()}`,
                    type: "ambiguous",
                    severity: "info",
                    message: `پایگاه دانش و مدل با هم ${judged.applied.length} واژه را اصلاح کردند: ${judged.applied.slice(0, 4).map((fix) => `«${fix.from}» ← «${fix.to}»`).join("، ")}. هر اصلاح در گزارش همین برگه ثبت شده است.`,
                  },
                ],
              };
              flags = normalized.flags;
            }
            if (judged.rejected.length) {
              flags = [...flags, {
                id: `flag_${randomUUID()}`,
                type: "ambiguous",
                severity: "warning",
                message: `${judged.rejected.length} پیشنهاد اصلاح پذیرفته نشد و خوانش دست‌نخورده ماند: ${judged.rejected.slice(0, 3).map((fix) => `«${fix.from}» (${fix.reason})`).join("، ")}.`,
              }];
            }
          } catch (error) {
            // The second pass is an improvement, not a requirement. A failed review must not
            // turn a finished grading into a failed one, and it must say so rather than vanish.
            flags = [...flags, {
              id: `flag_${randomUUID()}`,
              type: "provider_error",
              severity: "warning",
              message: error instanceof Error ? `بازبینی واژه‌ها با پایگاه دانش کامل نشد: ${error.message}` : "بازبینی واژه‌ها با پایگاه دانش کامل نشد.",
            }];
          }
        }
        /*
         * What is still not a word after the review, read back off the corrected text rather
         * than assumed. A word the base could suggest nothing for and the model did not fix is
         * exactly the word the teacher needs to see — a name, a dialect word, or a misreading
         * nobody could resolve. It stays in the reading and is named in the queue.
         */
        const afterText = normalized.questions.map((question) => ({ id: question.questionId, text: `${question.transcript} ${question.extractedAnswer}` }));
        const stillUnknown = findUnknownWords(afterText).map((issue) => issue.word);
        if (stillUnknown.length) {
          const emptyBase = storeStats().samples === 0 ? " پایگاه دستخط هنوز نمونه‌ای ندارد، پس پیشنهادی هم نداشت." : "";
          flags = [...flags, {
            id: `flag_${randomUUID()}`,
            type: "ambiguous",
            severity: "warning",
            message: `${stillUnknown.slice(0, 6).map((word) => `«${word}»`).join("، ")}${stillUnknown.length > 6 ? ` و ${stillUnknown.length - 6} واژهٔ دیگر` : ""} در فهرست واژگان فارسی نیست. یا واژهٔ تخصصی/محاوره‌ای/نام خاص است یا خوانش برگه نیاز به بازبینی دارد.${emptyBase}`,
          }];
        }
        normalized = { ...normalized, flags };
      }
    } catch {
      // A review that fails must not turn a finished grading into a failed one.
    }

    /*
     * Keep what was read, so the next sheet has something to be held against. This is written
     * after the result exists and before it is handed back: a reading that was never stored is
     * evidence the next review cannot use.
     */
    if (user) {
      try {
        const stored = normalized.questions.map((question) => `${question.transcript} ${question.extractedAnswer}`);
        const parsed = input as GradeApiRequest | undefined;
        await saveReading({
          id: `reading_${startedGrade.job.id}`,
          userId: user.id,
          jobId: startedGrade.job.id,
          submissionId: parsed?.submissionId ?? null,
          examId: parsed?.examId ?? null,
          words: wordsOf(stored.join(" ")),
        });
      } catch {
        // Storage trouble must not fail a finished grading.
      }
    }

    await recordJob("succeeded", usage);
    if (user && input) gradingInFlight.delete(`${user.id}:${(input as GradeApiRequest).submissionId || (input as GradeApiRequest).examId}`);
    finishImportJob(startedGrade.job.id, { result: normalized satisfies GradingResult, usage });
  } catch (error) {
    const message = error instanceof Error ? error.message : "تصحیح برگه کامل نشد.";
    if (user) gradingInFlight.delete(`${user.id}:${input?.submissionId || input?.examId || ""}`);
    await recordJob("failed", usage, message);
    if (error instanceof ProviderError) {
      // The raw message names the vendor, the model and socket codes. It is stored
      // on the job row for the administrator and never sent to a teacher.
      const safe = teacherSafeError(error);
      failImportJob(startedGrade.job.id, {
        status: providerErrorHttpStatus(error.status),
        message: isAdminRole(user?.role) ? error.message : safe.error,
        code: safe.code,
      });
    } else {
      const safe = teacherSafeError(error);
      failImportJob(startedGrade.job.id, {
        status: 500,
        message: isAdminRole(user?.role) ? message : safe.error,
        code: safe.code,
      });
    }
  }
  })();

  return NextResponse.json({ jobId: startedGrade.job.id, status: "working", step: startedGrade.job.step, reused: !startedGrade.created }, { status: 202 });
}
