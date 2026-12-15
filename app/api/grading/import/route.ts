import { appendFileSync } from "fs";
import { join } from "path";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ACCEPTED_FILE_TYPES, MAX_FILE_SIZE_BYTES } from "@/lib/file-constraints";
import type { AuthUser, GradeApiRequest, ProviderId } from "@/lib/types";
import { applyImportedAnswerKey, buildAnswerKeyImportPrompt } from "@/lib/server/answer-key-import-schema";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { claimPaidRequest, duplicateKey, releasePaidRequest } from "@/lib/server/duplicate-guard";
import { failImportJob, finishImportJob, findRunningImportJobByPrefix, setImportStep, startImportJob } from "@/lib/server/import-jobs";
import { dataDirectoryPath } from "@/lib/server/db";
import { readUserFile } from "@/lib/server/file-storage";
import { preparePageImages } from "@/lib/server/pdf-vision";
import { geminiSheetTokenEstimate } from "@/lib/provider-catalog";
import { getProviderConfig } from "@/lib/server/provider-config";
import { providerByteLimit } from "@/lib/server/provider-traits";
import { callProvider, ProviderError } from "@/lib/server/providers";
import { readPdfTextPages, textAsDocument } from "@/lib/server/pdf-text-reader";
import {
  buildQuestionImportPrompt,
  importNotesOf,
  normalizeImportedQuestions,
  QuestionImportValidationError,
  type QuestionImportResult,
} from "@/lib/server/question-import-schema";
import { loadWorkspace } from "@/lib/server/workspace-store";
import { providerErrorHttpStatus } from "@/lib/error-message";
import { isAdminRole, teacherSafeError } from "@/lib/server/teacher-safe-error";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * The pages of the single PDF that can be read exactly — and the pages that cannot.
 *
 * Only a single, purely-digital source qualifies, and after measurement the decision is made *per
 * page* rather than per file. One PDF holds the exam (pages 1–4, 85–91% Persian letters: prose) and
 * the official marking key (pages 5–7, 47–63%: formulas). The first version of this asked whether
 * *every* page was prose and, when the answer was no, sent all seven pages to a vision model — paying
 * to guess at four pages whose characters were already in hand.
 *
 * So: prose pages are read as text, formula pages are rendered as images, and both reach the model in
 * one prompt, which is the same prompt and the same schema as before. A page that has no layer at all
 * is a scan and takes the image path like any photo. Nothing is guessed either way.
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
  const assessment = await readPdfTextPages(sources[0]);
  if (!assessment.pages.length) {
    if (assessment.reason) console.log(`pdf text layer: none (${assessment.reason})`);
    return null;
  }
  if (!assessment.usable) {
    // No trustworthy characters anywhere; the images are the only reading, and the callers' existing
    // conversion path already handles that.
    console.log(`pdf text layer: unusable (${assessment.reason})`);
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
type ImportManifest = Array<{ file: number; sourceFile: number; name: string; role: string }>;
type PreparedImport = { providerFiles: GradeApiRequest["files"]; manifest: ImportManifest; textPlan: TextLayerPlan | null };

const ROLE_LABELS = { questions: "فقط سؤال", answers: "فقط کلید/پاسخ معلم", combined: "سؤال و کلید با هم" } as const;

/**
 * Reads/rasterises all source pages and builds the exact manifest the model receives.
 *
 * This is intentionally separate from POST's quick validation. For question imports it runs only
 * after a pollable job has been created, so PDF.js and canvas work cannot hold the start request open
 * or fail before the teacher gets a job id.
 */
async function prepareImportSources(
  files: GradeApiRequest["files"],
  input: ImportInput,
  provider: ProviderId,
  byteLimit: number,
  onStep?: (step: string) => void,
): Promise<PreparedImport> {
  const hasPdf = files.some((file) => file.type === "application/pdf");
  logImport(
    `start: ${files.length} source(s) [${files.map((file) => `${file.type.replace("application/", "")} ${Math.round(file.data.length * 0.75 / 1024)}KB`).join(", ")}], provider ${provider}`,
  );
  onStep?.(hasPdf ? "در حال بررسی متن و صفحه‌های PDF" : "در حال آماده‌سازی تصویرهای سؤال و کلید");
  const textPlan = input.mode === "questions-and-key" ? await pdfTextPlan(files) : null;
  logImport(`text layer ${textPlan ? (textPlan.scanned ? "none (scan)" : `prose pages ${textPlan.prosePages.join("/")}`) : "not applicable"}`);
  /* Only the pages that need eyes are rendered; the rest of the file is already read. */
  const renderOnly = textPlan && !textPlan.scanned && textPlan.formulaPages.length ? textPlan.formulaPages : undefined;

  // Keep a per-source budget, but share it over that source's PDF pages. Before this, a
  // five-page scan could claim 24 line parts *per page* and exceed the 40-attachment request
  // ceiling even though all of its source pages fit comfortably within the import budget.
  const partBudgetPerSource = Math.max(1, Math.floor(36 / Math.max(1, files.length)));
  const maxPartsPerSource = Math.max(1, Math.min(6, partBudgetPerSource));
  const linePartsPerSource = Math.max(1, Math.min(24, partBudgetPerSource));
  const providerFiles: GradeApiRequest["files"] = [];
  const manifest: ImportManifest = [];
  for (const [sourceIndex, file] of files.entries()) {
    onStep?.(hasPdf ? "در حال تبدیل و آماده‌سازی همهٔ صفحه‌های PDF" : "در حال آماده‌سازی تصویرهای سؤال و کلید");
    const converted = await preparePageImages(file, {
      provider,
      onlyPages: sourceIndex === 0 ? renderOnly : undefined,
      maxParts: maxPartsPerSource,
      lineParts: linePartsPerSource,
      maxTotalParts: partBudgetPerSource,
    });
    for (const providerFile of converted) {
      providerFiles.push(providerFile);
      manifest.push({ file: providerFiles.length, sourceFile: sourceIndex + 1, name: providerFile.name, role: ROLE_LABELS[input.sources[sourceIndex].kind] });
    }
  }

  // Refuse transparently if preserving every page still exceeds the one-request ceiling. Never
  // slice this array: the page manifest and the images must describe the same complete reading.
  if (providerFiles.length > 40) {
    throw new ProviderError("آماده‌سازی PDF به بیش از ۴۰ تصویر منجر شد؛ برای جلوگیری از حذف صفحه، این خواندن بدون ارسال متوقف شد.", 413);
  }
  const preparedBytes = providerFiles.reduce((sum, file) => sum + Math.floor(file.data.length * 0.75), 0);
  if (preparedBytes > byteLimit) {
    throw new ProviderError("حجم تصاویر صفحات پس از آماده‌سازی برای مدل زیاد است؛ هیچ صفحه‌ای حذف نشد و این خواندن بدون ارسال متوقف شد.", 413);
  }
  return { providerFiles, manifest, textPlan };
}

/**
 * "Did my reading survive?"
 *
 * A reload during a two-minute read used to leave the teacher with no way back to the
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
    if (input.mode === "answer-key-only") {
      if (input.sources.some((source) => source.kind !== "answers")) {
        return NextResponse.json({ error: "در حالت کلید جدا فقط فایل‌هایی با نقش «فقط کلید» پذیرفته می‌شود." }, { status: 400 });
      }
      if (!exam.questions.length || exam.questions.some((question) => !question.prompt.trim() || (["multiple_choice", "multiple_response"].includes(question.type) && question.options.filter((option) => option.trim()).length < 2))) {
        return NextResponse.json({ error: "برای خواندن کلید جدا، ابتدا صورت سؤال‌ها و گزینه‌های تستی را وارد یا از برگه بخوانید. کلید به همان سؤال‌های موجود اضافه می‌شود." }, { status: 400 });
      }
    }
    const config = await getProviderConfig();
    const files: GradeApiRequest["files"] = [];
    for (const source of input.sources) {
      const stored = await readUserFile(user.id, source.storedId);
      if (!stored) return NextResponse.json({ error: "یکی از برگه‌های سؤال یا کلید روی سرور پیدا نشد؛ دوباره بارگذاری کنید." }, { status: 404 });
      if (stored.data.length > MAX_FILE_SIZE_BYTES) return NextResponse.json({ error: `فایل «${stored.name}» بزرگ‌تر از ۱۰۰ مگابایت است.` }, { status: 413 });
      if (!(ACCEPTED_FILE_TYPES as readonly string[]).includes(stored.type)) return NextResponse.json({ error: `قالب فایل «${stored.name}» برای خواندن پشتیبانی نمی‌شود.` }, { status: 400 });
      files.push({ name: stored.name, type: stored.type as "image/jpeg" | "image/png" | "image/webp" | "application/pdf", data: stored.data.toString("base64") });
    }

    const byteLimit = providerByteLimit(config.provider);
    const sourceBytes = files.reduce((sum, file) => sum + Math.floor(file.data.length * 0.75), 0);
    if (sourceBytes > byteLimit && !files.some((file) => file.type === "application/pdf")) {
      return NextResponse.json({ error: "حجم تصاویر برای یک درخواست مدل زیاد است؛ تصاویر را فشرده یا به چند بخش تقسیم کنید. محدودیت ۱۰۰ مگابایت فقط مربوط به ذخیرهٔ فایل است." }, { status: 413 });
    }

    // This short path remains synchronous because the answer-key-only panel expects its
    // finished patch in the POST response. The combined question/key read below is a job.
    if (input.mode === "answer-key-only") {
      const prepared = await prepareImportSources(files, input, config.provider, byteLimit);
      const prompt = buildAnswerKeyImportPrompt(JSON.stringify(prepared.manifest), exam.questions);
      const response = await callProvider({ ...config, task: "answer-key-import", prompt, files: prepared.providerFiles });
      const draft = applyImportedAnswerKey(response.result, exam.questions);
      return NextResponse.json({ questions: draft.questions, warnings: draft.warnings, usage: response.usage });
    }

    // Create the job before reading PDF text, rasterising pages, or splitting images. Those
    // local steps used to run inside this POST; a five-page scan could be fully converted and
    // then refused before a job id existed, which looked like the app never started.
    const jobKey = `questions-import:${user.id}:${input.examId}:${duplicateKey([config.provider, config.model, ...input.sources.map((source) => source.storedId).sort()])}`;
    const started = startImportJob(jobKey);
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
      return NextResponse.json({ jobId: started.job.id, status: "failed" }, { status: 429 });
    }

    // Deliberately not awaited: the answer to this POST is the job id, not the draft.
    void (async () => {
      let providerCallStarted = false;
      try {
        const { providerFiles, manifest, textPlan } = await prepareImportSources(
          files,
          input,
          config.provider,
          byteLimit,
          (step) => setImportStep(started.job.id, step),
        );
        const prompt = buildQuestionImportPrompt(JSON.stringify(manifest));
        // Say the size of the bill before it is paid. On a free tier the number that hurts is
        // input tokens: every line part is a separate image the model tokenises, so a single
        // handwritten sheet is on the order of 19,000 tokens. The operator spent 300,000
        // "tokens" without ever seeing that figure, and found out only when they ran out.
        /*
         * The exam's own characters, when the file has them.
         *
         * A digital PDF — exported by a word processor, which is what a school's exam paper is — carries
         * every character in the file. Sending its pages to a vision model asks the model to guess at
         * pixels when the exact text was shipped alongside them: slower, billed, and strictly less
         * accurate than the text itself.
         *
         * The reading is offered only when the layer is unambiguously prose on every page. A scanned
         * sheet, a photographed one, and a mixed document whose key is full of formulas all fall back to
         * the eyes — a half-read formula is worse than an expensive correct look, and the platform has
         * no way to tell a misread `0.25` from a correct one after the fact.
         *
         * The text goes to the *same* prompt as the images, through the same schema and the same
         * normaliser: this changes what the model is looking at, not what it is asked or how its answer
         * is checked.
         */
        const textLayer = textPlan && !textPlan.scanned ? textPlan : null;
        /* Both branches produce a question-import result; naming it here keeps each branch's own
         * overload intact instead of widening to the grading shape. */
        let response: { result: QuestionImportResult; usage: { inputTokens: number; outputTokens: number } };
        if (textLayer) {
          const proseCount = textLayer.prosePages.length;
          const imageCount = textLayer.formulaPages.length;
          setImportStep(
            started.job.id,
            imageCount
              ? `در حال خواندن PDF: متن دقیق ${proseCount} صفحه و تصویر ${imageCount} صفحهٔ فرمولی`
              : `در حال خواندن متن خودِ PDF (${proseCount} صفحه، بدون فرستادن تصویر به مدل)`,
          );
          /* One prompt, both readings, each page labelled with which it is: the model is never asked
           * to reconcile two documents, and a question on a formula page is answered from the image
           * while the same question's wording comes from the characters. */
          const hybrid = imageCount
            ? `\n\nاین فایل دو بخش دارد و هر دو در ادامه آمده است:\n- صفحه‌های ${textLayer.prosePages.join("، ")} متن دقیق خودِ PDF هستند؛ همین نویسه‌ها مرجع صورت سؤال‌اند.\n- صفحه‌های ${textLayer.formulaPages.join("، ")} فقط به‌صورت تصویر آمده‌اند، چون فرمول‌هایشان در استخراج نویسه به‌هم می‌ریزد؛ صورت سؤال و بارم آن‌ها را از تصویر بخوان.\nهر جا تصویر و متن با هم اختلاف داشتند، برای همان صفحه تصویر مرجع است. اگر چیزی خوانده نشد، همان سؤال را complete=false بگذار.`
            : `\n\nاین فایل لایهٔ متنی دارد و متن زیر همان محتوای صفحه‌هاست، با نشانهٔ شمارهٔ هر صفحه. آن را مبنا بگیر؛ تصویری ارسال نشده است. هر جا فرمول یا شکلی در متن نیامده، همان سؤال را complete=false بگذار و در issues بنویس که تصویر لازم است.`;
          logImport(`reading: ${proseCount} page(s) as text, ${imageCount} page(s) as image, ${providerFiles.length} image part(s) attached`);
          providerCallStarted = true;
          response = await callProvider({
            ...config,
            task: "question-import",
            prompt: `${prompt}${hybrid}\n\n${textLayer.document}`,
            files: providerFiles,
          });
        } else {
          if (config.provider === "gemini") {
            const estimate = geminiSheetTokenEstimate(providerFiles.length);
            setImportStep(started.job.id, `در حال خواندن برگه‌ها با مدل (${providerFiles.length} تصویر، حدود ${estimate.toLocaleString("fa-IR")} توکن ورودی)`);
          } else {
            setImportStep(started.job.id, "در حال خواندن برگه‌ها با مدل");
          }
          providerCallStarted = true;
          response = await callProvider({ ...config, task: "question-import", prompt, files: providerFiles });
        }
        setImportStep(started.job.id, "در حال ساخت پیش‌نویس");
        const draft = normalizeImportedQuestions(response.result);
        // A question that was read but needs a human eye carries its own note. It is shown
        // as a warning beside that question, and stripped from the payload so the saved
        // exam keeps exactly the shape the rest of the app validates.
        const questionNotes = draft.questions.flatMap((question) =>
          importNotesOf(question).map((note) => `سؤال ${question.number}: ${note}`),
        );
        const questions = draft.questions.map((question) => {
          if (!importNotesOf(question).length) return question;
          const { importNotes: _notes, ...rest } = question as typeof question & { importNotes?: string[] };
          return rest;
        });
        finishImportJob(started.job.id, { questions, warnings: [...draft.warnings, ...questionNotes].slice(0, 40), usage: response.usage });
      } catch (error) {
        // PDF parsing/rasterisation and validation happen before the provider call; a failure
        // there is free and must not hold the duplicate guard. Provider 400/402 refusals also
        // prove the request was not billed by the model.
        if (!providerCallStarted || (error instanceof ProviderError && [400, 402].includes(error.status))) releasePaidRequest(jobKey);
        const admin = await requireWorkspaceUser().then((current) => isAdminRole(current.role)).catch(() => false);
        if (error instanceof ProviderError) {
          const safe = teacherSafeError(error);
          failImportJob(started.job.id, { status: providerErrorHttpStatus(error.status), message: admin ? error.message : safe.error, code: safe.code });
        } else if (error instanceof QuestionImportValidationError) {
          failImportJob(started.job.id, { status: error.status, message: error.message, issues: error.issues });
        } else {
          failImportJob(started.job.id, { status: 500, message: error instanceof Error ? error.message : "خواندن سؤال و کلید کامل نشد." });
        }
        /* The panel only ever shows the job's status, so an import that failed inside the background
         * task left nothing behind that an operator could read. Every branch above writes the same
         * line here: what failed, and what it said. */
        logImport(`job ${started.job.id} failed: ${error instanceof Error ? error.message : String(error)}`);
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
    const message = error instanceof Error ? error.message : "خواندن سؤال و کلید کامل نشد.";
    /* A non-provider failure is the one kind whose text the teacher used to see only as a stack trace
     * in a log they could not read. It is recorded here too, so a report of "the read stopped" has an
     * answer on the server that does not depend on reproducing it. */
    logImport(`crashed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    const status = error instanceof Error && error.message.includes("پیکربندی نشده") ? 400 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
