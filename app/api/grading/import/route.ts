import { appendFileSync } from "fs";
import { createHash } from "node:crypto";
import { join } from "path";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ACCEPTED_FILE_TYPES, MAX_FILE_SIZE_BYTES } from "@/lib/file-constraints";
import type { AuthUser, GradeApiRequest, ProviderId } from "@/lib/types";
import { buildQuestionsFromAnswerKeyDraft } from "@/lib/answer-key-draft";
import { applyImportedAnswerKey, buildAnswerKeyImportPrompt, getAnswerKeyQuestionMap } from "@/lib/server/answer-key-import-schema";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { claimPaidRequest, duplicateKey, releasePaidRequest } from "@/lib/server/duplicate-guard";
import { failImportJob, finishImportJob, findRunningImportJobByPrefix, setImportStep, startImportJob } from "@/lib/server/import-jobs";
import { dataDirectoryPath } from "@/lib/server/db";
import { readUserFile } from "@/lib/server/file-storage";
import { preparePageImages, splitLargeImages } from "@/lib/server/pdf-vision";
import { geminiSheetTokenEstimate } from "@/lib/provider-catalog";
import { getProviderConfig } from "@/lib/server/provider-config";
import { mergeAnswerKeyProviderResponses, mergeFocusedQuestionRecovery, mergeQuestionProviderResponses, recoverMissingQuestionImportResponses } from "@/lib/server/provider-import-batches";
import { callBudget } from "@/lib/server/context-budget";
import { planProviderFileBatchRun, runProviderFileBatches, type ProviderFileManifestEntry } from "@/lib/server/provider-file-batches";
import { callProvider, ProviderError } from "@/lib/server/providers";
import {
  buildRubricImportPrompt,
  mergeRubricImportResponses,
  mergeRubricReadIntoAnswerKey,
  mergeRubricReadIntoQuestionImport,
  type RubricImportResult,
} from "@/lib/server/rubric-import-schema";
import { PdfTextReadError, readPdfTextPages, textAsDocument } from "@/lib/server/pdf-text-reader";
import {
  buildQuestionImportPrompt,
  buildQuestionImportRepairPrompt,
  compactQuestionImportWarnings,
  importNotesOf,
  inferQuestionRecoveryPages,
  normalizeImportedQuestions,
  QuestionImportValidationError,
} from "@/lib/server/question-import-schema";
import { loadWorkspace } from "@/lib/server/workspace-store";
import { providerErrorHttpStatus } from "@/lib/error-message";
import { isAdminRole, teacherSafeError } from "@/lib/server/teacher-safe-error";
import { providerFailureDiagnostic } from "@/lib/server/provider-failure-log";

export const runtime = "nodejs";
export const maxDuration = 600;

/**
 * The pages of the single PDF that can be read exactly — and the pages that cannot.
 *
 * Only a single, purely-digital source qualifies, and after measurement the decision is made *per
 * page* rather than per file. This applies to the question-and-key import and to a separate answer-key
 * import: exact prose and printed score annotations are useful evidence even when the chosen vision
 * model is weaker at reading the small marks. Formula pages are still rendered as images. A page that
 * has no usable text layer is a scan and takes the image path like any photo. Nothing is guessed.
 */
type TextLayerPlan = {
  /** The exact characters, with a page marker per page, or "" when there are none to trust. */
  document: string;
  /** Pages whose characters are the reading. */
  prosePages: number[];
  /** Pages that must be looked at. */
  formulaPages: number[];
  /** Every page is an image: this is a scan, and the ordinary path is right. */
  scanned: boolean;
};

/**
 * One line per decision, in the data directory.
 *
 * A prebuilt server's stdout goes wherever the host sends it, and in this deployment that is nowhere
 * the operator can read — a diagnosis printed there is a diagnosis nobody sees. The data directory is
 * where the operator already looks for the database and the uploads, so it is where the reading log
 * goes. It records which pages were read as characters, which were looked at, and what a failure
 * actually said: exactly the three questions a teacher's report ("it read the wrong questions") or a
 * build bug ("every PDF is corrupt") needs answered.
 */
function logImport(event: string): void {
  try {
    appendFileSync(join(dataDirectoryPath(), "import-log.txt"), `${new Date().toISOString()} ${event}\n`);
  } catch {
    /* Logging must never be the reason an import fails. */
  }
}

async function pdfTextPlan(sources: Array<{ name: string; type: string; data: string }>): Promise<TextLayerPlan | null> {
  if (sources.length !== 1 || sources[0].type !== "application/pdf") return null;
  let assessment: Awaited<ReturnType<typeof readPdfTextPages>>;
  try {
    assessment = await readPdfTextPages(sources[0]);
  } catch (error) {
    if (error instanceof PdfTextReadError) {
      throw new ProviderError(
        `خواندن لایهٔ متنی PDF «${error.fileName}» کامل نشد؛ هیچ پیش‌نویسی ذخیره نشد. ${error.message}`,
        422,
      );
    }
    throw error;
  }
  if (!assessment.pages.length || !assessment.usable) {
    // This is a normal scan path, not a fatal error. PDF pages are still rendered locally and
    // submitted to the configured vision model; terminal output should say that plainly.
    const reason = assessment.reason || "متن قابل اتکایی از صفحه‌ها استخراج نشد.";
    console.info(`pdf scan detected: ${reason} صفحه‌ها به‌صورت محلی تصویرسازی و از مسیر بینایی خوانده می‌شوند.`);
    logImport(`pdf scan detected; local rasterization and vision path selected: ${reason}`);
    return null;
  }
  logImport(
    `pages: prose=[${assessment.prosePages}] formula=[${assessment.formulaPages}] charsPerPage=${assessment.averageChars} letterShare=[${assessment.pages.map((page) => page.letterShare).join(",")}]`,
  );
  return {
    document: textAsDocument(assessment),
    prosePages: assessment.prosePages,
    formulaPages: assessment.formulaPages,
    scanned: assessment.prosePages.length === 0,
  };
}

const requestSchema = z.object({
  examId: z.string().min(1).max(200),
  mode: z.enum(["questions-and-key", "answer-key-only"]).default("questions-and-key"),
  sources: z.array(z.object({
    storedId: z.string().min(1).max(180),
    kind: z.enum(["questions", "answers", "combined"]),
  })).min(1).max(30),
});

type ImportInput = z.infer<typeof requestSchema>;
type ImportManifest = ProviderFileManifestEntry[];
type PreparedImport = { providerFiles: GradeApiRequest["files"]; manifest: ImportManifest; textPlan: TextLayerPlan | null };

const ROLE_LABELS = { questions: "فقط سؤال", answers: "فقط کلید/پاسخ معلم", combined: "سؤال و کلید با هم" } as const;

function manifestPageNumber(name: string): number | undefined {
  const match = name.match(/(?:صفحه|page)\s*([0-9۰-۹٠-٩]+)/i);
  if (!match) return undefined;
  const normalized = match[1]
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
  const page = Number(normalized);
  return Number.isInteger(page) && page > 0 ? page : undefined;
}

/**
 * Reads/rasterises all source pages and builds the exact manifest the model receives.
 *
 * This is intentionally separate from POST's quick validation. It runs only after a pollable job has
 * been created, so PDF.js and canvas work cannot hold the start request open or fail before the
 * teacher gets a job id.
 */
async function prepareImportSources(
  files: GradeApiRequest["files"],
  input: ImportInput,
  provider: ProviderId,
  onStep?: (step: string) => void,
): Promise<PreparedImport> {
  const hasPdf = files.some((file) => file.type === "application/pdf");
  logImport(
    `start: ${files.length} source(s) [${files.map((file) => `${file.type.replace("application/", "")} ${Math.round(file.data.length * 0.75 / 1024)}KB`).join(", ")}], provider ${provider}`,
  );
  onStep?.(hasPdf ? "در حال بررسی متن و صفحه‌های PDF" : "در حال آماده‌سازی تصویرهای سؤال و کلید");
  const textPlan = hasPdf ? await pdfTextPlan(files) : null;
  logImport(`text layer ${!hasPdf ? "not applicable" : textPlan ? (textPlan.scanned ? "scan document" : `prose pages ${textPlan.prosePages.join("/")}; formula pages ${textPlan.formulaPages.join("/")}`) : "unavailable; local raster + vision fallback"}`);
  /* Only the pages that need eyes are rendered; the rest of the file is already read. */
  const renderOnly = textPlan && !textPlan.scanned ? textPlan.formulaPages : undefined;

  // A combined questions-and-key import is one reading task. Keep each PDF page whole so the
  // model sees the complete exam and its key together in one provider request whenever the provider
  // can accept it. The old 36-crop allowance turned a five-page PDF into eight question calls, then
  // sent those same combined-source pages through a second key pass. Dedicated key-only imports
  // retain their close-up crops because their only task is reading small marks.
  const fullPageRead = input.mode === "questions-and-key";
  const partBudgetPerSource = Math.max(1, Math.floor(36 / Math.max(1, files.length)));
  const maxPartsPerSource = fullPageRead ? 1 : Math.max(1, Math.min(6, partBudgetPerSource));
  const linePartsPerSource = fullPageRead ? 1 : Math.max(1, Math.min(24, partBudgetPerSource));
  const maxTotalPartsPerSource = fullPageRead ? undefined : partBudgetPerSource;
  const providerFiles: GradeApiRequest["files"] = [];
  const manifest: ImportManifest = [];
  for (const [sourceIndex, file] of files.entries()) {
    onStep?.(hasPdf ? "در حال تبدیل و آماده‌سازی همهٔ صفحه‌های PDF" : "در حال آماده‌سازی تصویرهای سؤال و کلید");
    const converted = await preparePageImages(file, {
      provider,
      onlyPages: sourceIndex === 0 ? renderOnly : undefined,
      maxParts: maxPartsPerSource,
      lineParts: linePartsPerSource,
      maxTotalParts: maxTotalPartsPerSource,
      onPdfPageCount: (pageCount) => logImport(`source ${sourceIndex + 1}: ${pageCount} PDF page(s) detected; no page-count cap applied`),
    });
    for (const providerFile of converted) {
      providerFiles.push(providerFile);
      const page = manifestPageNumber(providerFile.name);
      manifest.push({
        file: providerFiles.length,
        sourceFile: sourceIndex + 1,
        name: providerFile.name,
        role: ROLE_LABELS[input.sources[sourceIndex].kind],
        ...(page === undefined ? {} : { page }),
      });
    }
  }

  // No document-wide image cap: the provider batcher enforces only per-request file/byte limits.
  // Page count and order remain in the manifest even when the prepared set is much larger than 40.
  if (!providerFiles.length && !textPlan) {
    throw new ProviderError("از PDF هیچ تصویر صفحه‌ای ساخته نشد؛ هیچ درخواستی به مدل ارسال نشد. فایل را دوباره بارگذاری کنید یا از هر صفحه عکس بگیرید.", 422);
  }
  if (textPlan?.formulaPages.length && !providerFiles.length) {
    throw new ProviderError("صفحه‌های فرمولی PDF به تصویر تبدیل نشدند؛ هیچ صفحه‌ای برای مدل حذف‌شده فرض نشد و خواندن متوقف شد.", 422);
  }
  return { providerFiles, manifest, textPlan };
}

/**
 * A provider batch is only a transport slice; it must never be described as the whole PDF.
 * The model is told exactly what is and is not present so an absent page becomes an honest
 * incomplete item, not an invented answer or an apparently successful blank reading.
 */
function importBatchScopeNote(mode: ImportInput["mode"], batchIndex: number, batchCount: number, hasTextLayer: boolean, hasQuestionMap = true): string {
  if (batchCount <= 1) return "";
  const label = `دستهٔ ${batchIndex + 1} از ${batchCount}`;
  if (mode === "answer-key-only") {
    const mapScope = hasQuestionMap
      ? "همهٔ شماره‌های آزمون در نقشه آمده‌اند"
      : "هیچ نقشهٔ سؤال یا فایل سؤال موجود نیست؛ شماره را فقط از خود کلید بخوان";
    const evidenceScope = hasTextLayer
      ? "متن دقیق همهٔ صفحه‌های PDF نیز در همین پیام آمده است؛ ردیف‌های روشنِ آن متن مدرک حاضرند و می‌توانی آن‌ها را بخوانی. تصاویر این دسته برای بررسی علامت‌ها، فرمول‌ها و نمره‌های ریز هستند."
      : "فقط تصاویر همین دسته حاضرند؛ به صفحهٔ غایب استناد نکن.";
    return `\n\nاین فقط ${label} از تصاویر کلید است؛ ${mapScope}. ${evidenceScope} فقط پاسخ/نمره/معیارهایی را بیاور که مدرکشان در متن حاضر یا تصویر همین دسته دیده می‌شود؛ شماره‌های کاملاً بی‌مدرک را حذف کن. هر نمرهٔ جداگانهٔ خوانا را در rubric همان ردیف نگه دار. برای مدرکِ حاضر اما مبهم، complete=false و علت را در issues بنویس. پاسخ، نمره یا معیار را حدس نزن؛ دسته‌های دیگر جداگانه خوانده و خروجی‌ها با هم ادغام می‌شوند.`;
  }
  return `\n\nاین فقط ${label} از تصاویر فایل است؛ همهٔ تصویرهای PDF در این تماس حاضر نیستند. فقط از تصویرهای همین دسته و${hasTextLayer ? " متن دقیق استخراج‌شده‌ای که در همین پیام آمده" : " شواهدی که واقعاً در همین پیام دیده می‌شود"} استفاده کن. دربارهٔ تصویر یا صفحهٔ غایب حدس نزن؛ اگر سؤال ناقص است complete=false و علت را در issues بنویس. expectedQuestionCount را حذف کن، چون این دسته تعداد کل سؤال‌های کل فایل را نشان نمی‌دهد. خروجی دسته‌ها بعداً با هم ادغام می‌شود.`;
}

type RubricQuestionMap = Array<{ number: number; type: string; optionCount: number }>;
type RubricAuditCallResponse = { result: RubricImportResult; usage: { inputTokens: number; outputTokens: number } };

async function makeZoomedRubricImages(files: GradeApiRequest["files"]): Promise<GradeApiRequest["files"]> {
  const zoomed: GradeApiRequest["files"] = [];
  for (const file of files) zoomed.push(...await splitLargeImages([file], undefined, 2, 2));
  return zoomed;
}

/**
 * Gemma gets a separate, score-only second look at scans and formula-heavy PDF pages. It is deliberately optional:
 * every planning/model failure leaves the successful first import untouched.
 */
async function runFocusedRubricRead(options: {
  enabled: boolean;
  mode: ImportInput["mode"];
  provider: ProviderId;
  preparedFiles: GradeApiRequest["files"];
  role: string;
  questionMap: RubricQuestionMap;
  maxCalls: number;
  callsAlreadyUsed: number;
  onStep: (step: string) => void;
  onCallStart: () => void;
  onCallSuccess: () => void;
  call: (input: { files: GradeApiRequest["files"]; prompt: string; batchCount: number }) => Promise<RubricAuditCallResponse>;
}): Promise<{ result: RubricImportResult | null; usage: { inputTokens: number; outputTokens: number }; warnings: string[] }> {
  const empty = { result: null, usage: { inputTokens: 0, outputTokens: 0 }, warnings: [] as string[] };
  if (!options.enabled || !options.preparedFiles.length) return empty;

  const remainingCalls = Math.max(0, options.maxCalls - options.callsAlreadyUsed);
  if (!remainingCalls) {
    return { ...empty, warnings: ["بازخوانی تکمیلی ریزبارم به سقف تماس‌های امن نرسید؛ نتیجهٔ خوانش اولیه بدون تغییر حفظ شد."] };
  }

  let auditFiles: GradeApiRequest["files"];
  try {
    // The combined import keeps full pages for context. For a manageable scan, use two
    // line/band crops per page so parentheses are larger at the same `high` detail.
    // Key-only imports already use close-up parts and do not need to be rasterized again.
    auditFiles = options.mode === "answer-key-only" || options.preparedFiles.length > 20
      ? options.preparedFiles
      : await makeZoomedRubricImages(options.preparedFiles);
  } catch {
    auditFiles = options.preparedFiles;
  }
  const manifest: ProviderFileManifestEntry[] = auditFiles.map((file, index) => ({
    file: index + 1,
    sourceFile: 1,
    name: file.name,
    role: options.role,
  }));

  let planned: ReturnType<typeof planProviderFileBatchRun>;
  try {
    planned = planProviderFileBatchRun({
      provider: options.provider,
      files: auditFiles,
      manifest,
      maxCalls: options.maxCalls,
    });
  } catch (error) {
    const detail = error instanceof ProviderError ? teacherSafeError(error).error : "برنامه‌ریزی تصویرهای بازخوانی کامل نشد.";
    return { ...empty, warnings: [`بازخوانی تکمیلی ریزبارم انجام نشد؛ نتیجهٔ اولیه حفظ شد. ${detail}`] };
  }
  if (planned.batches.length > remainingCalls) {
    return { ...empty, warnings: [`بازخوانی تکمیلی ریزبارم به ${planned.batches.length} درخواست نیاز داشت، اما ${remainingCalls} تماس امن باقی مانده بود؛ نتیجهٔ اولیه حفظ شد.`] };
  }

  const responses: RubricAuditCallResponse[] = [];
  let failure: unknown;
  for (const [batchIndex, batch] of planned.batches.entries()) {
    if (batchIndex > 0 && planned.intervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, planned.intervalMs));
    }
    try {
      options.onStep(`در حال بازخوانی بزرگ‌نمایی‌شدهٔ ریزبارم، دستهٔ ${batchIndex + 1} از ${planned.batches.length} (${batch.files.length} تصویر)`);
    } catch {
      /* A status-panel update is not allowed to invalidate the successful first read. */
    }
    const prompt = buildRubricImportPrompt(
      JSON.stringify(batch.manifest),
      options.questionMap,
      { batchIndex, batchCount: planned.batches.length },
    );
    options.onCallStart();
    try {
      responses.push(await options.call({ files: batch.files, prompt, batchCount: planned.batches.length }));
      options.onCallSuccess();
    } catch (error) {
      failure = error;
      break;
    }
  }

  const usage = responses.reduce((sum, response) => ({
    inputTokens: sum.inputTokens + response.usage.inputTokens,
    outputTokens: sum.outputTokens + response.usage.outputTokens,
  }), { inputTokens: 0, outputTokens: 0 });
  const failureWarning = failure === undefined
    ? []
    : [`بازخوانی تکمیلی ریزبارم ${responses.length ? `پس از ${responses.length} دسته` : ""} کامل نشد؛ دسته‌های معتبرِ خوانده‌شده نگه داشته شدند و خوانش اولیه حذف نشد.${failure instanceof ProviderError ? ` ${teacherSafeError(failure).error}` : " سرویس‌دهنده پاسخ نداد."}`];
  if (!responses.length) return { ...empty, warnings: failureWarning };
  const result = mergeRubricImportResponses(responses.map((response) => response.result));
  return { result, usage, warnings: failureWarning };
}

/**
 * "Did my reading survive?"
 *
 * A reload during a long model read used to leave the teacher with no way back to the
 * work already paid for. This answers with the running job for a given exam, so the
 * panel can resume polling instead of buying the same read twice.
 */
export async function GET(request: Request) {
  try {
    const user = await requireWorkspaceUser();
    const examId = new URL(request.url).searchParams.get("examId") || "";
    if (!examId) return NextResponse.json({ error: "شناسهٔ آزمون لازم است." }, { status: 400 });
    const workspace = (await loadWorkspace(user.id)).data;
    if (!workspace?.exams.some((exam) => exam.id === examId)) {
      return NextResponse.json({ error: "این آزمون در فضای کاری شما پیدا نشد." }, { status: 403 });
    }
    // The id is what a reload loses; the exam is what it keeps. Matching on the key
    // prefix finds the read that was already paid for instead of starting a new one.
    const job = findRunningImportJobByPrefix(`questions-import:${user.id}:${examId}:`);
    return NextResponse.json(
      job
        ? { jobId: job.id, status: "working", step: job.step, elapsedSeconds: Math.round((Date.now() - job.startedAt) / 1000) }
        : { status: "idle" },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "وضعیت خواندن برگه معلوم نشد." }, { status });
  }
}

export async function POST(request: Request) {
  let user: AuthUser | undefined;
  try {
    user = await requireWorkspaceUser();
    const input = requestSchema.parse(await request.json());
    const workspace = (await loadWorkspace(user.id)).data;
    const exam = workspace?.exams.find((item) => item.id === input.examId);
    if (!exam) {
      return NextResponse.json({ error: "این آزمون در فضای کاری شما پیدا نشد." }, { status: 403 });
    }
    if (input.mode === "answer-key-only" && input.sources.some((source) => source.kind !== "answers")) {
      return NextResponse.json({ error: "در حالت کلید جدا فقط فایل‌هایی با نقش «فقط کلید» پذیرفته می‌شود." }, { status: 400 });
    }
    // A key is useful even before the question sheet exists. The wizard starts with an empty
    // placeholder row, so an incomplete/blank list is deliberately treated as no map; the model
    // reads only the key, and its numbered rows later become reviewable questions with explicit
    // “question text unavailable” markers rather than invented stems.
    const answerKeyQuestionMap = getAnswerKeyQuestionMap(exam.questions);
    const hasCompleteQuestionMap = answerKeyQuestionMap.length > 0;
    const config = await getProviderConfig();
    const files: GradeApiRequest["files"] = [];
    for (const source of input.sources) {
      const stored = await readUserFile(user.id, source.storedId);
      if (!stored) return NextResponse.json({ error: "یکی از برگه‌های سؤال یا کلید روی سرور پیدا نشد؛ دوباره بارگذاری کنید." }, { status: 404 });
      if (stored.data.length > MAX_FILE_SIZE_BYTES) return NextResponse.json({ error: `فایل «${stored.name}» بزرگ‌تر از ۱۰۰ مگابایت است.` }, { status: 413 });
      if (!(ACCEPTED_FILE_TYPES as readonly string[]).includes(stored.type)) return NextResponse.json({ error: `قالب فایل «${stored.name}» برای خواندن پشتیبانی نمی‌شود.` }, { status: 400 });
      files.push({ name: stored.name, type: stored.type as "image/jpeg" | "image/png" | "image/webp" | "application/pdf", data: stored.data.toString("base64") });
    }

    // Source totals may exceed one provider request. The background job rasterizes locally,
    // then partitions images by the configured provider's file and byte limits.

    // Create the job before reading PDF text, rasterising pages, or splitting images. Those
    // local steps used to run inside this POST; a five-page scan could be fully converted and
    // then refused before a job id existed, which looked like the app never started.
    const answerKeyMapIdentity = input.mode === "answer-key-only"
      ? createHash("sha256").update(JSON.stringify(answerKeyQuestionMap.map((question) => ({ number: question.number, type: question.type, options: question.options })))).digest("hex")
      : "";
    const jobKey = `questions-import:${user.id}:${input.examId}:${input.mode}:${duplicateKey([input.mode, config.provider, config.model, answerKeyMapIdentity, ...input.sources.map((source) => source.storedId).sort()])}`;
    const started = startImportJob(jobKey, Date.now(), "import", { ownerId: user.id });
    if (!started.created) {
      // Same exam, same pages, same model, still running: hand back the job in flight
      // instead of buying the same work a second time.
      return NextResponse.json({ jobId: started.job.id, status: started.job.status, step: started.job.step, reused: true }, { status: 202 });
    }
    const claimed = claimPaidRequest(jobKey);
    if (!claimed) {
      failImportJob(started.job.id, {
        status: 429,
        message: "همین برگه چند لحظه پیش خوانده شد و همان درخواست دوباره ارسال نشد تا دوبار هزینه نشود. نتیجهٔ همان خواندن را ببینید؛ اگر خطا داد، حدود یک دقیقه بعد دوباره بخوانید.",
      });
      return NextResponse.json({
        jobId: started.job.id,
        status: "failed",
        error: "همین برگه چند لحظه پیش خوانده شد و دوباره ارسال نشد تا دوبار هزینه نشود. نتیجهٔ همان خواندن را ببینید؛ اگر خطا داده، حدود یک دقیقه بعد دوباره تلاش کنید.",
      }, { status: 429 });
    }

    // Deliberately not awaited: the POST returns a pollable job, even when several provider
    // requests are needed. This also keeps the separate-key path away from reverse-proxy timeouts.
    void (async () => {
      let providerCallStarted = false;
      let providerCallsStarted = 0;
      let providerCallsSucceeded = 0;
      try {
        const { providerFiles, manifest, textPlan } = await prepareImportSources(
          files,
          input,
          config.provider,
          (step) => setImportStep(started.job.id, step),
        );

        if (input.mode === "answer-key-only") {
          const batchRun = await runProviderFileBatches({
            provider: config.provider,
            files: providerFiles,
            manifest,
            buildPrompt: (batchManifest, batchIndex, batchCount) => {
              const textDocument = textPlan && !textPlan.scanned ? textPlan.document : undefined;
              return `${buildAnswerKeyImportPrompt(JSON.stringify(batchManifest), answerKeyQuestionMap, { textDocument })}${importBatchScopeNote("answer-key-only", batchIndex, batchCount, Boolean(textDocument), hasCompleteQuestionMap)}`;
            },
            onStep: ({ batchIndex, batchCount, fileCount }) => {
              const step = batchCount > 1
                ? `در حال خواندن کلید، دستهٔ ${batchIndex + 1} از ${batchCount} (${fileCount} تصویر)`
                : "در حال خواندن کلید جدا";
              setImportStep(started.job.id, step);
              logImport(`answer-key batch ${batchIndex + 1}/${batchCount}: ${fileCount} image(s)`);
            },
            onCallStart: () => { providerCallStarted = true; providerCallsStarted += 1; },
            onCallSuccess: () => { providerCallsSucceeded += 1; },
            call: ({ files: batchFiles, prompt, batchCount }) => callProvider({
              ...config,
              task: "answer-key-import",
              allowEmptyAnswerKeyBatch: batchCount > 1,
              prompt,
              files: batchFiles,
            }),
          });
          setImportStep(started.job.id, "در حال ادغام کلیدهای خوانده‌شده");
          const merged = mergeAnswerKeyProviderResponses(batchRun.responses, providerFiles.length);
          const rubricAudit = await runFocusedRubricRead({
            enabled: config.provider === "openrouter"
              && /gemma/i.test(config.model)
              && files.length === 1
              && files[0].type === "application/pdf"
              && (!textPlan || textPlan.scanned || textPlan.formulaPages.length > 0)
              && merged.result.answers.length > 0,
            mode: input.mode,
            provider: config.provider,
            preparedFiles: providerFiles,
            role: ROLE_LABELS[input.sources[0].kind],
            questionMap: answerKeyQuestionMap.map((question) => ({
              number: question.number,
              type: question.type,
              optionCount: question.options.length,
            })),
            maxCalls: callBudget(process.env, config.provider).maxCalls,
            callsAlreadyUsed: providerCallsStarted,
            onStep: (step) => { setImportStep(started.job.id, step); logImport(step); },
            onCallStart: () => { providerCallStarted = true; providerCallsStarted += 1; },
            onCallSuccess: () => { providerCallsSucceeded += 1; },
            call: ({ files: auditFiles, prompt }) => callProvider({
              ...config,
              task: "rubric-import",
              prompt,
              files: auditFiles,
            }),
          });
          if (rubricAudit.result) {
            const reconciled = mergeRubricReadIntoAnswerKey(merged.result, rubricAudit.result);
            merged.result = {
              ...reconciled.result,
              warnings: [...new Set([...reconciled.result.warnings, ...reconciled.warnings, ...rubricAudit.warnings])].slice(0, 100),
            };
            merged.usage = {
              inputTokens: merged.usage.inputTokens + rubricAudit.usage.inputTokens,
              outputTokens: merged.usage.outputTokens + rubricAudit.usage.outputTokens,
            };
            logImport(`Gemma rubric re-read: ${reconciled.improvedQuestionNumbers.length} answer-key row(s) updated`);
          } else if (rubricAudit.warnings.length) {
            merged.result = { ...merged.result, warnings: [...new Set([...merged.result.warnings, ...rubricAudit.warnings])].slice(0, 100) };
            logImport("Gemma rubric re-read skipped or failed; original answer-key extraction retained");
          }
          if (!merged.result.answers.length) {
            throw new ProviderError("از فایل کلید هیچ ردیف شماره‌دار و قابل‌خواندنی برنگشت؛ فایل اصلی را بررسی کنید. هیچ پاسخ حدسی ذخیره نشد.", 422);
          }
          if (!hasCompleteQuestionMap) {
            const answerKeyDraft = {
              ...merged.result,
              sourceNames: files.map((file) => file.name),
              importedAt: new Date().toISOString(),
            };
            const generated = buildQuestionsFromAnswerKeyDraft(answerKeyDraft);
            finishImportJob(started.job.id, {
              answerKeyDraft,
              questions: generated.questions,
              warnings: generated.warnings,
              usage: merged.usage,
            });
            logImport(`detached answer key stored: ${merged.result.answers.length} numbered row(s), ${generated.questions.length} reviewable question row(s); no complete question map was present`);
            return;
          }
          const draft = applyImportedAnswerKey(merged.result, answerKeyQuestionMap);
          finishImportJob(started.job.id, { questions: draft.questions, warnings: draft.warnings, usage: merged.usage });
          return;
        }

        /*
         * The exam's own characters, when the file has them. A digital PDF can be read as text;
         * a scan has no selectable text and follows the local raster + vision route instead.
         * In a mixed document the extracted prose accompanies each image batch, while formula
         * pages are rendered only once and attached only to the batch that contains them.
         */
        const textLayer = textPlan && !textPlan.scanned ? textPlan : null;
        let textSupplement = "";
        if (textLayer) {
          const proseCount = textLayer.prosePages.length;
          const formulaCount = textLayer.formulaPages.length;
          setImportStep(
            started.job.id,
            formulaCount
              ? `در حال خواندن PDF: متن دقیق ${proseCount} صفحه و تصویر ${formulaCount} صفحهٔ فرمولی`
              : `در حال خواندن متن خود PDF (${proseCount} صفحه، بدون تصویرسازی غیرضروری)`,
          );
          const hybrid = formulaCount
            ? `\n\nاین فایل دو بخش دارد و هر دو در ادامه آمده است:\n- صفحه‌های ${textLayer.prosePages.join("، ")} متن دقیق خود PDF هستند؛ همین نویسه‌ها مرجع صورت سؤال‌اند.\n- صفحه‌های ${textLayer.formulaPages.join("، ")} به‌صورت تصویر در دسته‌های مربوط آمده‌اند، چون فرمول‌هایشان در استخراج نویسه به‌هم می‌ریزد؛ جزئیات آن‌ها را فقط از تصویر همان دسته بخوان.\nهر جا تصویر و متن با هم اختلاف داشتند، برای همان صفحه تصویر مرجع است. اگر چیزی خوانده نشد، همان سؤال را complete=false بگذار.`
            : `\n\nاین PDF لایهٔ متنی قابل‌اعتماد دارد؛ متن زیر محتوای صفحه‌ها با شمارهٔ هر صفحه است. آن را مبنا بگیر و فرمول یا شکلی را که در متن نیامده حدس نزن؛ در آن حالت complete=false بگذار.`;
          textSupplement = `${hybrid}\n\n${textLayer.document}`;
          logImport(`reading: prose=[${textLayer.prosePages.join("/")}] formula=[${textLayer.formulaPages.join("/")}], ${providerFiles.length} image part(s)`);
        }

        const totalCallBudget = callBudget(process.env, config.provider).maxCalls;
        const questionPlan = planProviderFileBatchRun({ provider: config.provider, files: providerFiles, manifest });
        if (questionPlan.batches.length > totalCallBudget) {
          throw new ProviderError(
            `خواندن کامل سؤال‌ها، پاسخ‌ها و بارم این فایل به ${questionPlan.batches.length} درخواست نیاز دارد، اما سقف امن فعلی ${totalCallBudget} است؛ پیش از ارسال هر صفحه متوقف شد و هیچ بخشی حذف نشد. فایل را کوچک‌تر کنید یا سقف درخواست‌های امن را افزایش دهید.`,
            413,
          );
        }

        const batchRun = await runProviderFileBatches({
          provider: config.provider,
          files: providerFiles,
          manifest,
          maxCalls: totalCallBudget,
          buildPrompt: (batchManifest, batchIndex, batchCount) =>
            `${buildQuestionImportPrompt(JSON.stringify(batchManifest))}${textSupplement}${importBatchScopeNote("questions-and-key", batchIndex, batchCount, Boolean(textLayer))}`,
          onStep: ({ batchIndex, batchCount, fileCount }) => {
            const prefix = batchCount > 1 ? `در حال خواندن دستهٔ ${batchIndex + 1} از ${batchCount}` : "در حال خواندن برگه‌ها با مدل";
            const estimate = config.provider === "gemini" && fileCount > 0 ? geminiSheetTokenEstimate(fileCount) : 0;
            const step = estimate
              ? `${prefix} (${fileCount} تصویر، حدود ${estimate.toLocaleString("fa-IR")} توکن ورودی)`
              : batchCount > 1 ? `${prefix} (${fileCount} تصویر)` : textLayer ? "در حال خواندن متن PDF با مدل" : prefix;
            setImportStep(started.job.id, step);
            logImport(`question batch ${batchIndex + 1}/${batchCount}: ${fileCount} image(s)`);
          },
          onCallStart: () => { providerCallStarted = true; providerCallsStarted += 1; },
          onCallSuccess: () => { providerCallsSucceeded += 1; },
          call: ({ files: batchFiles, prompt, batchCount }) => callProvider({
            ...config,
            task: "question-import",
            allowEmptyQuestionBatch: batchCount > 1,
            prompt,
            files: batchFiles,
          }),
        });
        const initialExpectedQuestionCount = batchRun.batches.length === 1
          ? batchRun.responses[0]?.result.expectedQuestionCount
          : undefined;
        // Keep recovery responses small enough that a long answer key cannot truncate a
        // multi-question repair again. The per-request provider schema is unchanged; only
        // the requested printed question number is narrowed to one at a time.
        const recoveryCallLimit = Math.max(0, Math.min(24, totalCallBudget - batchRun.batches.length));
        const targetedRecoveryCall = (expectedQuestionCount: number, questionNumbers: number[]) => {
          providerCallStarted = true;
          providerCallsStarted += 1;
          return callProvider({
            ...config,
            task: "question-import",
            allowEmptyQuestionBatch: true,
            prompt: `${buildQuestionImportRepairPrompt(JSON.stringify(manifest), expectedQuestionCount, questionNumbers)}${textSupplement}`,
            files: providerFiles,
          }).then((repairResponse) => {
            providerCallsSucceeded += 1;
            return repairResponse;
          });
        };
        const recovery = batchRun.batches.length === 1 && initialExpectedQuestionCount !== undefined
          ? await recoverMissingQuestionImportResponses(batchRun.responses[0], {
              maxAdditionalCalls: recoveryCallLimit,
              maxQuestionsPerCall: 1,
              intervalMs: callBudget(process.env, config.provider).intervalMs,
              onStep: ({ questionNumbers, callNumber }) => {
                setImportStep(
                  started.job.id,
                  `در حال تکمیل هدفمند سؤال‌های ${questionNumbers.join("، ")} از ${initialExpectedQuestionCount}`,
                );
                logImport(`question recovery ${callNumber}: targets ${questionNumbers.join(",")}`);
              },
              call: (questionNumbers) => targetedRecoveryCall(initialExpectedQuestionCount, questionNumbers),
            })
          : undefined;
        const questionResponses = [...(recovery?.responses ?? batchRun.responses)];
        const recoveryWarnings: string[] = [];
        if (recovery?.missingQuestionNumbers.length) {
          const recoveredCount = recovery.recoveredQuestionNumbers.filter((number) =>
            recovery.missingQuestionNumbers.includes(number),
          ).length;
          recoveryWarnings.push(
            `بازیابی هدفمند سؤال‌ها: ${recoveredCount} از ${recovery.missingQuestionNumbers.length} شمارهٔ جاافتاده در ${recovery.attemptedCalls} تماس تکمیلی برگردانده شد.`,
          );
          if (recovery.failure) {
            const safeFailure = recovery.failure instanceof ProviderError
              ? teacherSafeError(recovery.failure).error
              : "سرویس‌دهنده در درخواست تکمیلی پاسخ معتبر نداد.";
            recoveryWarnings.push(`بازیابی هدفمند متوقف شد؛ پیش‌نویس اولیه حفظ شد. ${safeFailure}`);
          }
        }

        setImportStep(started.job.id, "در حال ادغام پاسخ‌های همهٔ دسته‌ها و ساخت پیش‌نویس");
        const mergeQuestionResponses = (responses = questionResponses) => {
          const merged = mergeQuestionProviderResponses(responses, providerFiles.length, {
            addTransportBatchWarning: batchRun.batches.length > 1,
            ...(initialExpectedQuestionCount === undefined ? {} : { expectedQuestionCount: initialExpectedQuestionCount }),
          });
          merged.result.warnings = [...new Set([...merged.result.warnings, ...recoveryWarnings])].slice(0, 100);
          return merged;
        };
        let response = mergeQuestionResponses();
        let draft = normalizeImportedQuestions(response.result);
        const recoveryCallsUsed = recovery?.attemptedCalls ?? 0;

        /*
         * A structurally valid JSON row can still be replaced by a blank slot in the draft normaliser
         * (for example, an impossible rubric total) or collapsed as an overlapping duplicate. Retry
         * those source numbers too so recovery can restore readable content, not just row alignment.
         */
        if (
          initialExpectedQuestionCount !== undefined
          && (
            draft.questions.length < initialExpectedQuestionCount
            || draft.droppedSourceQuestionNumbers.length > 0
            || draft.deduplicatedQuestionNumbers.length > 0
          )
          && recoveryCallsUsed < recoveryCallLimit
        ) {
          const rawNumbers = new Set(response.result.questions.map((question) => question.number));
          const absentFromModel = Array.from(
            { length: initialExpectedQuestionCount },
            (_, index) => index + 1,
          ).filter((number) => !rawNumbers.has(number));
          const requestedAgain = [...new Set([
            ...absentFromModel,
            ...draft.droppedSourceQuestionNumbers,
            ...draft.deduplicatedQuestionNumbers,
          ])].filter((number) =>
            Number.isInteger(number) && number >= 1 && number <= initialExpectedQuestionCount,
          );

          if (requestedAgain.length) {
            const targetSet = new Set(requestedAgain);
            const repairSeed = {
              result: {
                ...response.result,
                questions: response.result.questions.filter((question) => !targetSet.has(question.number)),
              },
              usage: { inputTokens: 0, outputTokens: 0 },
            };
            const followUp = await recoverMissingQuestionImportResponses(repairSeed, {
              maxAdditionalCalls: recoveryCallLimit - recoveryCallsUsed,
              maxQuestionsPerCall: 1,
              intervalMs: callBudget(process.env, config.provider).intervalMs,
              onStep: ({ questionNumbers, callNumber }) => {
                const overallCall = recoveryCallsUsed + callNumber;
                setImportStep(
                  started.job.id,
                  `در حال اصلاح سؤال‌های نهایی ${questionNumbers.join("، ")} (${overallCall}/${recoveryCallLimit})`,
                );
                logImport(`post-normalization recovery ${overallCall}: targets ${questionNumbers.join(",")}`);
              },
              call: (questionNumbers) => targetedRecoveryCall(initialExpectedQuestionCount, questionNumbers),
            });
            const followUpResponses = followUp.responses.slice(1);
            if (followUp.attemptedCalls > 0) {
              const candidateResponses = questionResponses.map((existing) => ({
                ...existing,
                result: {
                  ...existing.result,
                  questions: existing.result.questions.filter((question) => !targetSet.has(question.number)),
                },
              }));
              candidateResponses.push(...followUpResponses);
              const candidateMerged = mergeQuestionResponses(candidateResponses);
              const candidateDraft = normalizeImportedQuestions(candidateMerged.result);
              const readableTargetCount = (questions: typeof draft.questions) => new Set(
                questions.filter((question) => targetSet.has(question.number) && question.prompt.trim()).map((question) => question.number),
              ).size;
              const candidateImproves = candidateDraft.questions.length > draft.questions.length
                || candidateDraft.questions.filter((question) => !question.prompt.trim()).length < draft.questions.filter((question) => !question.prompt.trim()).length
                || candidateDraft.dropped.length < draft.dropped.length
                || readableTargetCount(candidateDraft.questions) > readableTargetCount(draft.questions);
              if (candidateImproves) {
                questionResponses.splice(0, questionResponses.length, ...candidateResponses);
                response = candidateMerged;
                draft = candidateDraft;
              } else {
                // Keep the already-usable extraction if a retry did not improve the actual draft,
                // but still account for every provider token and warning from the retry.
                questionResponses.push(...followUpResponses.map((retry) => ({
                  ...retry,
                  result: { ...retry.result, questions: [] },
                })));
                response = mergeQuestionResponses();
                draft = normalizeImportedQuestions(response.result);
              }
            }
            if (followUp.missingQuestionNumbers.length) {
              const recoveredCount = followUp.recoveredQuestionNumbers.filter((number) =>
                followUp.missingQuestionNumbers.includes(number),
              ).length;
              recoveryWarnings.push(
                `پس از بررسی پیش‌نویس، ${recoveredCount} از ${followUp.missingQuestionNumbers.length} شمارهٔ ردشده یا جاافتاده در ${followUp.attemptedCalls} تماس تکمیلی بازخوانی شد.`,
              );
            }
            if (followUp.failure) {
              const safeFailure = followUp.failure instanceof ProviderError
                ? teacherSafeError(followUp.failure).error
                : "سرویس‌دهنده در بازخوانی تکمیلی پاسخ معتبر نداد.";
              recoveryWarnings.push(`بازخوانی سؤال‌های ردشده متوقف شد؛ پیش‌نویس قبلی حفظ شد. ${safeFailure}`);
            }
            if (followUp.unresolvedQuestionNumbers.length) {
              recoveryWarnings.push(`شمارهٔ سؤال‌های ${followUp.unresolvedQuestionNumbers.join("، ")} پس از بازخوانی هنوز پاسخ معتبر ندارند.`);
            }
            response = mergeQuestionResponses();
            draft = normalizeImportedQuestions(response.result);
          }
        }
        if (initialExpectedQuestionCount !== undefined && draft.questions.length < initialExpectedQuestionCount) {
          recoveryWarnings.push(
            `پس از بازیابی هدفمند، پیش‌نویس نهایی ${draft.questions.length} از ${initialExpectedQuestionCount} سؤال را دارد؛ شمارش کامل تأیید نشد.`,
          );
          response = mergeQuestionResponses();
          draft = normalizeImportedQuestions(response.result);
        }

        // A combined source may have readable questions but an answer key that the first
        // pass did not join to them. Re-read only missing keys and rows with explicit rubric
        // data, using the same configured provider/model and the same source pages. This is
        // deliberately conditional and bounded; it is not a second unconditional key pass.
        const expectsAnswerKey = input.sources.some((source) => source.kind === "combined" || source.kind === "answers");
        const focusedRows = response.result.questions.filter((question) => question.prompt.trim() && (
          (expectsAnswerKey && !question.answer.trim())
          || question.maxScore <= 0
          || question.rubric.length > 0
          || question.issues.some((issue) => /نمره|بارم|کلید|پاسخ مرجع/.test(issue))
        ));
        const focusedQuestionNumbers = [...new Set(focusedRows.map((question) => question.number))]
          .filter((number) => Number.isInteger(number) && number > 0)
          .sort((left, right) => left - right);
        if (focusedQuestionNumbers.length) {
          const availablePages = manifest.flatMap((entry) => entry.page === undefined ? [] : [entry.page]);
          const recoveryPages = files.length === 1 && files[0].type === "application/pdf"
            ? inferQuestionRecoveryPages(response.result.questions, focusedQuestionNumbers, availablePages)
            : [];
          let focusedFiles = providerFiles;
          let focusedManifest = manifest;
          if (recoveryPages.length && availablePages.length) {
            const pageSet = new Set(recoveryPages);
            const selected = manifest.flatMap((entry, index) => pageSet.has(entry.page ?? -1) ? [{ index, entry }] : []);
            if (selected.length) {
              focusedFiles = selected.map(({ index }) => providerFiles[index]);
              focusedManifest = selected.map(({ entry }, index) => ({ ...entry, file: index + 1 }));
            }
          }
          const focusedPlanResult = (() => {
            try {
              return { plan: planProviderFileBatchRun({
                provider: config.provider,
                files: focusedFiles,
                manifest: focusedManifest,
                maxCalls: 1,
              }) } as const;
            } catch (error) {
              return { error } as const;
            }
          })();
          const focusedCallLimit = Math.max(0, Math.min(24, totalCallBudget - providerCallsStarted));
          if ("error" in focusedPlanResult) {
            const detail = focusedPlanResult.error instanceof ProviderError
              ? teacherSafeError(focusedPlanResult.error).error
              : "تصویرهای لازم برای بازخوانی هدفمند برنامه‌ریزی نشدند.";
            recoveryWarnings.push(`بازخوانی هدفمند کلید/بارم انجام نشد؛ خوانش اولیه حفظ شد. ${detail}`);
          } else if (focusedPlanResult.plan.batches.length !== 1) {
            recoveryWarnings.push("بازخوانی هدفمند کلید/بارم به بیش از یک دسته نیاز داشت؛ برای جلوگیری از ارسال ناقص یا خارج از سقف، خوانش اولیه حفظ شد.");
          } else if (focusedCallLimit > 0) {
            const expectedForRepair = response.result.expectedQuestionCount
              ?? Math.max(1, ...response.result.questions.map((question) => question.number), ...focusedQuestionNumbers);
            const repairSeed = {
              result: { ...response.result, questions: [], expectedQuestionCount: expectedForRepair },
              usage: { inputTokens: 0, outputTokens: 0 },
            };
            const focusedRecovery = await recoverMissingQuestionImportResponses(repairSeed, {
              maxAdditionalCalls: focusedCallLimit,
              maxQuestionsPerCall: 4,
              questionNumbers: focusedQuestionNumbers,
              intervalMs: callBudget(process.env, config.provider).intervalMs,
              onStep: ({ questionNumbers, callNumber }) => {
                setImportStep(started.job.id, `در حال بازخوانی کلید/بارم سؤال‌های ${questionNumbers.join("، ")} (${callNumber}/${focusedCallLimit})`);
                logImport(`focused answer/score reread ${callNumber}: targets ${questionNumbers.join(",")}; pages ${recoveryPages.join(",") || "all"}`);
              },
              call: (questionNumbers) => {
                providerCallStarted = true;
                providerCallsStarted += 1;
                const allPagesPresent = focusedFiles.length === providerFiles.length;
                const countKnown = response.result.expectedQuestionCount !== undefined;
                const prompt = `${buildQuestionImportRepairPrompt(
                  JSON.stringify(focusedManifest),
                  expectedForRepair,
                  questionNumbers,
                  {
                    hasWholeDocument: allPagesPresent,
                    expectedQuestionCountKnown: countKnown,
                    sourcePages: recoveryPages.length ? recoveryPages : undefined,
                    focus: questionNumbers.some((number) => !response.result.questions.find((question) => question.number === number)?.answer.trim())
                      ? "answer-key"
                      : "score-rubric",
                  },
                )}${textSupplement}`;
                return callProvider({
                  ...config,
                  task: "question-import",
                  allowEmptyQuestionBatch: true,
                  prompt,
                  files: focusedFiles,
                }).then((repairResponse) => {
                  providerCallsSucceeded += 1;
                  return repairResponse;
                });
              },
            });
            const rereadResults = focusedRecovery.responses.slice(1).map((item) => item.result);
            const focusedMerge = mergeFocusedQuestionRecovery(response.result, rereadResults, focusedQuestionNumbers);
            const failedOrUnresolved = focusedRecovery.unresolvedQuestionNumbers;
            const rereadWarnings = [
              ...focusedMerge.warnings,
              ...(focusedRecovery.failure ? [`بازخوانی هدفمند کلید/بارم کامل نشد؛ خوانش اولیه حفظ شد.${focusedRecovery.failure instanceof ProviderError ? ` ${teacherSafeError(focusedRecovery.failure).error}` : " سرویس‌دهنده پاسخ نداد."}`] : []),
              ...(failedOrUnresolved.length ? [`بازخوانی هدفمند برای سؤال‌های ${failedOrUnresolved.join("، ")} پاسخ معتبر نداد؛ دادهٔ اولیه حذف نشد.`] : []),
            ];
            const rereadUsage = rereadResults.length
              ? focusedRecovery.responses.slice(1).reduce((sum, item) => ({
                  inputTokens: sum.inputTokens + item.usage.inputTokens,
                  outputTokens: sum.outputTokens + item.usage.outputTokens,
                }), { inputTokens: 0, outputTokens: 0 })
              : { inputTokens: 0, outputTokens: 0 };
            response = {
              ...response,
              result: { ...focusedMerge.result, warnings: [...new Set([...focusedMerge.result.warnings, ...rereadWarnings])].slice(0, 100) },
              usage: {
                inputTokens: response.usage.inputTokens + rereadUsage.inputTokens,
                outputTokens: response.usage.outputTokens + rereadUsage.outputTokens,
              },
            };
            draft = normalizeImportedQuestions(response.result);
            logImport(`focused answer/score reread: ${focusedMerge.improvedQuestionNumbers.length} row(s) improved out of ${focusedQuestionNumbers.length} target(s)`);
          } else {
            recoveryWarnings.push("بازخوانی هدفمند کلید/بارم به سقف امن تماس‌ها رسید؛ خوانش اولیه حفظ شد.");
          }
        }

        const rubricAudit = await runFocusedRubricRead({
          enabled: config.provider === "openrouter"
            && /gemma/i.test(config.model)
            && files.length === 1
            && files[0].type === "application/pdf"
            && (!textPlan || textPlan.scanned || textPlan.formulaPages.length > 0)
            && response.result.questions.length > 0,
          mode: input.mode,
          provider: config.provider,
          preparedFiles: providerFiles,
          role: ROLE_LABELS[input.sources[0].kind],
          questionMap: response.result.questions.map((question) => ({
            number: question.number,
            type: question.type,
            optionCount: question.options.length,
          })),
          maxCalls: totalCallBudget,
          callsAlreadyUsed: providerCallsStarted,
          onStep: (step) => { setImportStep(started.job.id, step); logImport(step); },
          onCallStart: () => { providerCallStarted = true; providerCallsStarted += 1; },
          onCallSuccess: () => { providerCallsSucceeded += 1; },
          call: ({ files: auditFiles, prompt }) => callProvider({
            ...config,
            task: "rubric-import",
            prompt,
            files: auditFiles,
          }),
        });
        if (rubricAudit.result) {
          const reconciled = mergeRubricReadIntoQuestionImport(response.result, rubricAudit.result);
          response = {
            ...response,
            result: {
              ...reconciled.result,
              warnings: [...new Set([...reconciled.result.warnings, ...reconciled.warnings, ...rubricAudit.warnings])].slice(0, 100),
            },
            usage: {
              inputTokens: response.usage.inputTokens + rubricAudit.usage.inputTokens,
              outputTokens: response.usage.outputTokens + rubricAudit.usage.outputTokens,
            },
          };
          draft = normalizeImportedQuestions(response.result);
          logImport(`Gemma rubric re-read: ${reconciled.improvedQuestionNumbers.length} question row(s) updated`);
        } else if (rubricAudit.warnings.length) {
          response = {
            ...response,
            result: { ...response.result, warnings: [...new Set([...response.result.warnings, ...rubricAudit.warnings])].slice(0, 100) },
          };
          draft = normalizeImportedQuestions(response.result);
          logImport("Gemma rubric re-read skipped or failed; original question extraction retained");
        }

        // A question that was read but needs a human eye carries its own note. It is shown
        // as a warning beside that question, and stripped from the payload so the saved
        // exam keeps exactly the shape the rest of the app validates.
        const warnings = compactQuestionImportWarnings(draft.warnings, draft.questions, {
          expectedQuestionCount: response.result.expectedQuestionCount,
          expectsAnswerKey,
        });
        const questions = draft.questions.map((question) => {
          if (!importNotesOf(question).length) return question;
          const { importNotes: _notes, ...rest } = question as typeof question & { importNotes?: string[] };
          return rest;
        });
        const usage = response.usage;

        finishImportJob(started.job.id, {
          questions,
          expectedQuestionCount: response.result.expectedQuestionCount,
          warnings: warnings.slice(0, 100),
          usage,
        });
      } catch (error) {
        // Local parsing and batch planning are free. A refusal before the first successful
        // batch releases the claim; after any successful batch we keep it to prevent paying
        // twice for the same already-read pages.
        if (!providerCallStarted || (providerCallsSucceeded === 0 && error instanceof ProviderError && [400, 402].includes(error.status))) {
          releasePaidRequest(jobKey);
        }
        if (error instanceof ProviderError) {
          const safe = teacherSafeError(error);
          const diagnostic = `provider=${config.provider}; model=${config.model}; ${providerFailureDiagnostic(error, config.apiKey)}`;
          failImportJob(started.job.id, {
            status: providerErrorHttpStatus(error.status),
            message: safe.error,
            diagnostic,
            code: safe.code,
          });
        } else if (error instanceof QuestionImportValidationError) {
          failImportJob(started.job.id, { status: error.status, message: error.message, issues: error.issues });
        } else {
          const safe = teacherSafeError(error);
          failImportJob(started.job.id, {
            status: 500,
            message: safe.error,
            diagnostic: `provider=${config.provider}; model=${config.model}; ${providerFailureDiagnostic(error, config.apiKey)}`,
          });
        }
        logImport(`job ${started.job.id} failed after ${providerCallsSucceeded} successful provider call(s): provider=${config.provider}; model=${config.model}; ${providerFailureDiagnostic(error, config.apiKey)}`);
      }
    })();

    return NextResponse.json({ jobId: started.job.id, status: "working", step: started.job.step }, { status: 202 });
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof ProviderError) {
      // Same rule as grading: the vendor and model names stay with the administrator.
      const safe = teacherSafeError(error);
      logImport(`failed: ${error.status} ${error.message}`);
      const admin = await requireWorkspaceUser().then((current) => isAdminRole(current.role)).catch(() => false);
      return NextResponse.json(
        admin ? { error: error.message, teacherMessage: safe.error, code: safe.code } : { error: safe.error, code: safe.code },
        { status: providerErrorHttpStatus(error.status) },
      );
    }
    if (error instanceof QuestionImportValidationError) return NextResponse.json({ error: error.message, issues: error.issues }, { status: error.status });
    if (error instanceof z.ZodError) return NextResponse.json({ error: "شناسهٔ آزمون یا فایل‌های سؤال و کلید معتبر نیست." }, { status: 400 });
    /* A non-provider failure is the one kind whose text the teacher used to see only as a stack trace
     * in a log they could not read. Keep the full detail in the server log, but pass only the safe
     * explanation through the teacher-facing response. */
    logImport(`crashed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    const safe = teacherSafeError(error);
    const status = error instanceof Error && error.message.includes("پیکربندی نشده") ? 400 : 500;
    return NextResponse.json({ error: safe.error, code: safe.code }, { status });
  }
}
