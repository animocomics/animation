"use client";

import { type ChangeEvent, type DragEvent, useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Eye, FileImage, FileText, Info, KeyRound, ListPlus, LoaderCircle, ScanText, Trash2, UploadCloud, XCircle } from "lucide-react";
import { ACCEPTED_FILE_EXTENSIONS, ACCEPTED_FILE_LABEL, ACCEPTED_FILE_TYPES, MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_LABEL } from "../../lib/file-constraints";
import { buildQuestionsFromAnswerKeyDraft } from "../../lib/answer-key-draft";
import { summarizeQuestionDraftLimitations } from "../../lib/question-draft-summary";
import { deleteStoredFile, getStoredFile, storeFile } from "../../lib/file-store";
import { useApp } from "../../lib/app-context";
import type { Exam, QuestionSourceFile, QuestionSourceKind } from "../../lib/types";
import { toReadablePlainText } from "../../lib/plain-text-math";
import { faNumber, formatBytes, uid } from "../../lib/utils";

type ImportPatch = Partial<Pick<Exam, "questions" | "questionSources" | "questionsNeedReview" | "questionsImported" | "questionImportWarnings" | "answerKeyDraft">>;

function fileType(file: File): string {
  if ((ACCEPTED_FILE_TYPES as readonly string[]).includes(file.type)) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "png") return "image/png";
  if (extension === "webp") return "image/webp";
  if (extension === "pdf") return "application/pdf";
  return file.type;
}

type ImportJobSnapshot = {
  status: "working" | "done" | "failed";
  step?: string;
  elapsedSeconds?: number;
  questions?: Exam["questions"];
  answerKeyDraft?: Exam["answerKeyDraft"];
  warnings?: string[];
  error?: string;
  issues?: string[];
  /** Sent by the job poll route only to an administrator; contains a scrubbed upstream cause. */
  diagnostic?: string;
};

const POLL_INTERVAL_MS = 1_500;

function pollDelayMs(startedAt: number): number {
  // Long PDFs can require many sequential provider calls. Ease back to one status poll
  // every ten seconds instead of declaring a still-working server job abandoned.
  const stage = Math.floor(Math.max(0, Date.now() - startedAt) / 30_000);
  return Math.min(10_000, POLL_INTERVAL_MS * 2 ** stage);
}

/**
 * Waits for a server-side reading job and reports the step it is on.
 *
 * Each request here is tiny and completes in milliseconds, which is the whole point:
 * the host's proxy has nothing to time out, so a model call of up to ten minutes no
 * longer arrives as a 504 with no draft.
 */
async function pollImportJob(
  jobId: string,
  onProgress: (progress: { step: string; seconds: number }) => void,
): Promise<ImportJobSnapshot> {
  const startedAt = Date.now();
  let transientFailures = 0;
  for (;;) {
    await new Promise((resolve) => window.setTimeout(resolve, pollDelayMs(startedAt)));
    let snapshot: ImportJobSnapshot | null = null;
    try {
      const response = await fetch(`/api/grading/import/${encodeURIComponent(jobId)}`, { cache: "no-store" });
      if (response.ok) {
        snapshot = (await response.json()) as ImportJobSnapshot;
      } else if (response.status >= 500 || response.status === 429) {
        transientFailures += 1;
        if (transientFailures < 5) continue;
        return { status: "failed", error: `وضعیت خواندن برگه از سرور خوانده نشد (HTTP ${response.status}). نتیجه را از پیش‌نویس بررسی کنید و در صورت نیاز دوباره بفرستید.` };
      } else {
        const payload = await response.json().catch(() => ({} as { error?: string }));
        return { status: "failed", error: payload.error ?? `وضعیت خواندن برگه خوانده نشد (HTTP ${response.status}).` };
      }
    } catch {
      // A dropped poll is not a dropped job: the server keeps working, so retry.
      transientFailures += 1;
      if (transientFailures < 5) continue;
      return { status: "failed", error: "ارتباط با سرور در میانهٔ خواندن قطع شد. نتیجه ممکن است کامل شده باشد؛ یک بار وضعیت را ببینید و در صورت نیاز دوباره بفرستید." };
    }
    transientFailures = 0;
    if (!snapshot) continue;
    if (snapshot.status === "working") {
      onProgress({ step: snapshot.step ?? "در حال خواندن برگه‌ها", seconds: snapshot.elapsedSeconds ?? 0 });
      continue;
    }
    return snapshot;
  }
}

export function QuestionSourceImporter({ examId, sources, needsReview, imported, warnings, answerKeyDraft, questions = [], questionCount = 0, questionMapReady = false, onChange, onBusyChange, beforeRead }: {
  examId: string;
  sources: QuestionSourceFile[];
  needsReview?: boolean;
  imported?: boolean;
  answerKeyDraft?: Exam["answerKeyDraft"];
  questions?: Exam["questions"];
  questionCount?: number;
  questionMapReady?: boolean;
  warnings?: string[];
  onChange: (patch: ImportPatch) => void;
  onBusyChange?: (busy: boolean) => void;
  beforeRead?: () => Promise<void>;
}) {
  const { notify } = useApp();
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingKind = useRef<QuestionSourceKind>("combined");
  const [busy, setBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [errorDetails, setErrorDetails] = useState<string[]>([]);
  const [technicalDiagnostic, setTechnicalDiagnostic] = useState("");
  // Set once a paid read has been sent for the current file selection. It is what
  // makes the cost visible *before* a second click, and it is cleared whenever the
  // sources change (new evidence means a new request is genuinely needed).
  const [lastSentAt, setLastSentAt] = useState<number | null>(null);
  // The reading runs as a job on the server, and this is its progress shown to the
  // teacher: which step it is on and how long it has been running. Silence for a
  // minute is what made a slow read look like a hang.
  const [jobProgress, setJobProgress] = useState<{ step: string; seconds: number } | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const answerKeyOnly = sources.length > 0 && sources.every((source) => source.kind === "answers");
  const generatedFromKey = Boolean(answerKeyDraft && imported && questionCount > 0);
  const canBuildQuestionsFromSavedKey = Boolean(answerKeyDraft && !generatedFromKey && !questionMapReady);
  const importNotes = [...new Set([...(warnings ?? []), ...(answerKeyDraft?.warnings ?? [])].map((warning) => warning.trim()).filter(Boolean))];
  const reviewLimitations = summarizeQuestionDraftLimitations(questions, importNotes);

  // A reload during a long read used to lose the work that had already been paid
  // for, and the only visible option was to send it again. On mount, ask the server
  // whether a read for this exam is still running and, if so, pick the polling back up.
  useEffect(() => {
    if (!examId || busy) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(`/api/grading/import?examId=${encodeURIComponent(examId)}`, { cache: "no-store" });
        if (!response.ok) return;
        const state = (await response.json()) as { jobId?: string; status?: string };
        if (cancelled || !state.jobId || state.status !== "working") return;
        setWorking(true);
        setJobProgress({ step: "ادامهٔ خواندن قبلی", seconds: 0 });
        const finished = await pollImportJob(state.jobId, setJobProgress);
        if (cancelled) return;
        if (finished.status === "failed") {
          setErrorDetails(finished.issues ?? []);
          setTechnicalDiagnostic(finished.diagnostic ?? "");
          notify({ title: "پیش‌نویس ساخته نشد", description: finished.error ?? "خواندن برگه کامل نشد.", variant: "error" });
        } else if (finished.answerKeyDraft) {
          if (finished.questions?.length) {
            onChange({
              answerKeyDraft: finished.answerKeyDraft,
              questions: finished.questions,
              questionsImported: true,
              questionImportWarnings: finished.warnings ?? [],
              questionsNeedReview: true,
            });
            notify({
              title: "پیش‌نویس سؤال‌ها از کلید بازیابی شد",
              description: `${faNumber(finished.questions.length)} ردیف شماره‌دار از کلید ساخته شد؛ صورت سؤال از فایل موجود نبود و هیچ متن یا نمره‌ای حدس زده نشده است. پیش از تصحیح، موارد هشدار را بررسی کنید.`,
              variant: "success",
            });
          } else {
            onChange({ answerKeyDraft: finished.answerKeyDraft });
            notify({ title: "کلید مستقل بازیابی شد", description: `${faNumber(finished.answerKeyDraft.answers.length)} ردیف از کلید قبلی ذخیره شد؛ لازم نبود دوباره بفرستید.`, variant: "success" });
          }
        } else if (finished.questions?.length) {
          onChange({ questions: finished.questions, answerKeyDraft: undefined, questionsImported: true, questionImportWarnings: finished.warnings ?? [], questionsNeedReview: true });
          const readableCount = finished.questions.filter((question) => question.prompt.trim()).length;
          const blankCount = finished.questions.length - readableCount;
          notify({
            title: blankCount ? `${faNumber(readableCount)} سؤال خوانا شد؛ ${faNumber(blankCount)} جای خالی حفظ شد` : `${faNumber(readableCount)} سؤال خوانده شد`,
            description: "نتیجهٔ خواندن قبلی بازیابی شد؛ لازم نبود دوباره بفرستید.",
            variant: "success",
          });
        }
      } catch {
        // No resumable work, or the network is still down. Saying nothing is right:
        // this is a background check, not an action the teacher asked for.
      } finally {
        if (!cancelled) {
          setJobProgress(null);
          setWorking(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // Deliberately only on exam change: re-running this on every render would re-attach
    // to the same job repeatedly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [examId]);

  const setWorking = (value: boolean) => {
    setBusy(value);
    onBusyChange?.(value);
  };

  const updateSources = (next: QuestionSourceFile[]) => {
    setLastSentAt(null);
    const includesQuestionEvidence = next.some((source) => source.kind !== "answers");
    onChange({
      questionSources: next,
      // A key-only attachment does not change or invalidate the question draft. New question evidence does.
      questionsNeedReview: includesQuestionEvidence ? true : Boolean(imported && needsReview),
      ...(next.length ? {} : { questionImportWarnings: [] }),
    });
  };

  const chooseFiles = (kind: QuestionSourceKind) => {
    pendingKind.current = kind;
    inputRef.current?.click();
  };

  const processFiles = async (files: File[], kind: QuestionSourceKind) => {
    if (!files.length || busy) return;
    setErrorDetails([]);
    setTechnicalDiagnostic("");
    setWorking(true);
    const added: QuestionSourceFile[] = [];
    try {
      for (const file of files) {
        const type = fileType(file);
        if (!(ACCEPTED_FILE_TYPES as readonly string[]).includes(type)) {
          notify({ title: `فرمت ${file.name} پشتیبانی نمی‌شود`, description: `فقط ${ACCEPTED_FILE_LABEL} پذیرفته می‌شود.`, variant: "error" });
          continue;
        }
        if (file.size < 10 || file.size > MAX_FILE_SIZE_BYTES) {
          notify({ title: `حجم ${file.name} مجاز نیست`, description: `حجم هر فایل باید حداکثر ${MAX_FILE_SIZE_LABEL} باشد.`, variant: "error" });
          continue;
        }
        const id = uid("question_source");
        await storeFile(id, file, type);
        added.push({ id, storedId: id, name: file.name, type, size: file.size, kind });
      }
      if (added.length) {
        updateSources([...sources, ...added]);
        const label = kind === "answers" ? "کلید و پاسخ‌نامه" : kind === "questions" ? "برگه‌های سؤال" : "برگه‌های سؤال و کلید";
        notify({ title: `${label} ذخیره شد`, description: `${faNumber(added.length)} فایل آمادهٔ خواندن است؛ نیازی به تنظیم دوبارهٔ نقش نیست.`, variant: "success" });
      }
    } catch (error) {
      if (added.length) updateSources([...sources, ...added]);
      notify({ title: "ذخیرهٔ برگه کامل نشد", description: error instanceof Error ? error.message : "دوباره تلاش کنید.", variant: "error" });
    } finally {
      setWorking(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const onInput = (event: ChangeEvent<HTMLInputElement>) => {
    const kind = pendingKind.current;
    pendingKind.current = "combined";
    void processFiles(Array.from(event.target.files ?? []), kind);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    void processFiles(Array.from(event.dataTransfer.files), "combined");
  };

  const removeSource = async (source: QuestionSourceFile) => {
    updateSources(sources.filter((item) => item.id !== source.id));
    try { await deleteStoredFile(source.storedId); } catch (error) {
      notify({ title: "حذف فایل از سرور ناموفق بود", description: error instanceof Error ? error.message : "دوباره تلاش کنید.", variant: "error" });
    }
  };

  const previewSource = async (source: QuestionSourceFile) => {
    try {
      const stored = await getStoredFile(source.storedId);
      if (!stored) throw new Error("فایل روی سرور پیدا نشد؛ دوباره بارگذاری کنید.");
      const url = URL.createObjectURL(stored.blob);
      window.open(url, "_blank", "noopener,noreferrer");
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      notify({ title: "نمایش فایل ممکن نشد", description: error instanceof Error ? error.message : "دوباره تلاش کنید.", variant: "error" });
    }
  };

  const readSources = async (forceKeyOnly = false) => {
    if (!sources.length || busy) return;
    const keyOnly = forceKeyOnly || sources.every((source) => source.kind === "answers");
    const selectedSources = keyOnly ? sources.filter((source) => source.kind === "answers") : sources;
    if (!selectedSources.length) return;
    // A second send of the same files is a second bill for identical work. This is
    // a confirmation, not a block: a teacher whose first attempt failed for a reason
    // the panel cannot see still gets to retry, but by choosing to.
    if (lastSentAt && Date.now() - lastSentAt < 120_000) {
      const confirmed = typeof window === "undefined" ? false : window.confirm("همین برگه‌ها کمتر از دو دقیقه پیش خوانده شدند. اگر پاسخ قبلی خطا داد، اول آن خطا را بخوانید؛ بعضی خطاها با تکرار درست نمی‌شوند. دوباره بفرستم؟");
      if (!confirmed) return;
    }
    setErrorDetails([]);
    setTechnicalDiagnostic("");
    setWorking(true);
    setJobProgress({ step: "در حال ارسال برگه‌ها", seconds: 0 });
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      await beforeRead?.();
      const response = await fetch("/api/grading/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ examId, mode: keyOnly ? "answer-key-only" : "questions-and-key", sources: selectedSources.map((source) => ({ storedId: source.storedId, kind: source.kind })) }),
      });
      setLastSentAt(Date.now());

      // Reading a sheet is a job now, not a page load. The POST answers in
      // milliseconds with a job id; the work continues on the server no matter what
      // happens to this connection, which is exactly what stops the host's proxy from
      // cutting a slow model call off at one minute and reporting a 504.
      if (response.status === 202) {
        const started = await response.json().catch(() => ({} as { jobId?: string }));
        if (!started.jobId) throw new Error("سرور خواندن برگه را شروع نکرد؛ یک بار دیگر بفرستید.");
        const finished = await pollImportJob(started.jobId, (progress) => {
          setJobProgress(progress);
        });
        if (finished.status === "failed") {
          setErrorDetails(finished.issues ?? []);
          setTechnicalDiagnostic(finished.diagnostic ?? "");
          throw new Error(finished.error ?? "خواندن برگه کامل نشد.");
        }
        if (finished.answerKeyDraft) {
          if (finished.questions?.length) {
            onChange({
              answerKeyDraft: finished.answerKeyDraft,
              questions: finished.questions,
              questionsImported: true,
              questionImportWarnings: finished.warnings ?? [],
              questionsNeedReview: true,
            });
            notify({
              title: "سؤال‌های شماره‌دار از روی کلید ساخته شد",
              description: `${faNumber(finished.questions.length)} سؤال از شماره‌های کلید ساخته شد؛ صورت سؤال، نمرهٔ نامشخص یا معیار تشریحیِ غایب حدس زده نشده است. پیش‌نویس را بررسی کنید؛ موارد ناقص برای معلم می‌مانند.`,
              variant: "success",
            });
          } else {
            onChange({ answerKeyDraft: finished.answerKeyDraft });
            notify({
              title: "کلید مستقل ذخیره شد",
              description: `کلید به‌تنهایی پذیرفته شد: ${faNumber(finished.answerKeyDraft.answers.length)} ردیف شماره‌دار و ${faNumber(finished.answerKeyDraft.answers.reduce((sum, entry) => sum + (entry.rubric?.length ?? 0), 0))} معیارِ صریح نگه داشته شد. هیچ ردیف یکتای قابل‌ساختی نبود؛ شماره‌ها و موارد مبهم را بررسی کنید.`,
              variant: "success",
            });
          }
          return;
        }
        if (!finished.questions?.length) throw new Error("مدل هیچ سؤال یا ردیف کلیدی کاملی برنگرداند؛ هیچ پیش‌نویسی ذخیره نشد.");
        onChange({
          questions: finished.questions,
          ...(selectedSources.some((source) => source.kind !== "questions") ? { answerKeyDraft: undefined } : {}),
          questionsImported: true,
          questionImportWarnings: finished.warnings ?? [],
          questionsNeedReview: true,
        });
        const readableCount = finished.questions.filter((question) => question.prompt.trim()).length;
        const blankCount = finished.questions.length - readableCount;
        notify({
          title: keyOnly
            ? `کلید جدا روی ${faNumber(finished.questions.length)} سؤال نشست`
            : blankCount
              ? `${faNumber(readableCount)} سؤال خوانا شد؛ ${faNumber(blankCount)} جای خالی حفظ شد`
              : `${faNumber(readableCount)} سؤال خوانده شد`,
          description: keyOnly
            ? "صورت سؤال تغییر نکرد؛ پاسخ، نمرهٔ صریح و معیارهای بارمِ خوانده‌شده در پیش‌نویس نشستند. همه را با کلید اصلی مقایسه و تأیید کنید."
            : blankCount
              ? "شمارهٔ جای خالی در پیش‌نویس ثابت مانده است؛ آن را از روی برگه کامل کنید و سؤال‌های بعدی جابه‌جا نشده‌اند."
              : "شمار سؤال‌های برگه را با این عدد مقایسه کنید؛ اگر سؤالی جا افتاده، همان بخش را دوباره و واضح‌تر بخوانید.",
          variant: "success",
        });
        return;
      }
      // The reply is not always JSON: a proxy in front of the app answers a request
      // that ran too long with its own HTML 504 page. This POST now returns in
      // milliseconds, so a 504 here means the proxy cut even that — not that the sheet
      // was too big. The old sentence ("send fewer pages") sent the teacher to shrink a
      // sheet that was never the problem, so it now names the real cause.
      const rawText = await response.text().catch(() => "");
      let payload: { error?: string; issues?: string[]; questions?: Exam["questions"]; answerKeyDraft?: Exam["answerKeyDraft"]; warnings?: string[] } = {};
      try {
        payload = JSON.parse(rawText) as typeof payload;
      } catch {
        payload = {};
      }
      if (!response.ok) {
        setErrorDetails(payload.issues ?? []);
        if (!payload.error) {
          const gatewayTimeout = response.status === 502 || response.status === 503 || response.status === 504;
          throw new Error(gatewayTimeout
            ? `پروکسی هاست حتی درخواست شروع خواندن را هم قطع کرد (HTTP ${response.status}). این دیگر به اندازهٔ برگه ربطی ندارد؛ خواندن برگه در همین نسخه بلافاصله جواب می‌دهد. یک بار دیگر بزنید و اگر تکرار شد، همین جمله را برای مدیر بفرستید.`
            : `پاسخ سرور خوانا نبود (HTTP ${response.status}). این معمولاً از پروکسی یا تنظیمات هاست می‌آید، نه از فایل شما؛ جزئیات را برای مدیر بفرستید.`);
        }
        throw new Error(payload.error);
      }
      if (!rawText.trim()) throw new Error("سرور پاسخی برنگرداند (پاسخ خالی)؛ درخواست پیش از رسیدن به برنامه قطع شده است. یک بار دیگر بزنید.");
      if (payload.answerKeyDraft) {
        if (payload.questions?.length) {
          onChange({
            answerKeyDraft: payload.answerKeyDraft,
            questions: payload.questions,
            questionsImported: true,
            questionImportWarnings: payload.warnings ?? [],
            questionsNeedReview: true,
          });
          notify({
            title: "سؤال‌های شماره‌دار از روی کلید ساخته شد",
            description: `${faNumber(payload.questions.length)} سؤال از شماره‌های کلید ساخته شد؛ صورت سؤال، نمرهٔ نامشخص یا معیار تشریحیِ غایب حدس زده نشده است. پیش‌نویس را بررسی کنید؛ موارد ناقص برای معلم می‌مانند.`,
            variant: "success",
          });
        } else {
          onChange({ answerKeyDraft: payload.answerKeyDraft });
          notify({ title: "کلید مستقل ذخیره شد", description: `${faNumber(payload.answerKeyDraft.answers.length)} ردیف شماره‌دار کلید حفظ شد؛ سؤال شماره‌دار یکتایی برای ساخت پیدا نشد.`, variant: "success" });
        }
        return;
      }
      if (!payload.questions?.length) throw new Error("مدل هیچ سؤال کاملی برنگرداند؛ هیچ پیش‌نویسی ذخیره نشد.");
      onChange({ questions: payload.questions, questionsImported: true, questionImportWarnings: payload.warnings ?? [], questionsNeedReview: true });
      notify({
        title: keyOnly ? "کلید جدا روی سؤال‌ها نشست" : "پیش‌نویس سؤال‌ها ساخته شد",
        description: keyOnly ? "صورت سؤال دست‌نخورده ماند؛ پاسخ، نمرهٔ صریح و معیارهای بارمِ خوانده‌شده در پیش‌نویس نشستند. همه را با کلید اصلی مقایسه و سپس تأیید کنید." : "همهٔ صورت‌ها، کلیدها و نمره‌ها را با برگهٔ اصلی مقایسه و سپس تأیید کنید.",
        variant: "success",
      });
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === "AbortError";
      notify({
        title: aborted ? "درخواست لغو شد" : keyOnly ? "کلید جدا خوانده نشد" : "پیش‌نویس ساخته نشد",
        description: aborted ? "درخواست لغو شد. پیش از فرستادن دوباره، نتیجه را بررسی کنید." : error instanceof Error ? error.message : "دوباره تلاش کنید.",
        variant: aborted ? "info" : "error",
      });
    } finally {
      controllerRef.current = null;
      setJobProgress(null);
      setWorking(false);
    }
  };

  const buildFromSavedKey = () => {
    if (!answerKeyDraft) return;
    const shouldReplace = typeof window === "undefined" || !questionCount
      || window.confirm("سؤال‌های پیش‌نویس فعلی با ردیف‌های شماره‌دار و یکتای کلید جایگزین می‌شوند. صورت سؤال، نمرهٔ نامشخص یا معیار بارم از روی حدس ساخته نمی‌شود. ادامه می‌دهید؟");
    if (!shouldReplace) return;
    const generated = buildQuestionsFromAnswerKeyDraft(answerKeyDraft);
    if (!generated.questions.length) {
      notify({ title: "سؤالی از این کلید ساخته نشد", description: generated.warnings[generated.warnings.length - 1] || "شماره‌های کلید تکراری یا نامعتبرند؛ فایل اصلی را بررسی کنید.", variant: "error" });
      return;
    }
    onChange({
      questions: generated.questions,
      questionsImported: true,
      questionImportWarnings: generated.warnings,
      questionsNeedReview: true,
    });
    notify({
      title: "سؤال‌های شماره‌دار از کلید ساخته شد",
      description: `${faNumber(generated.questions.length)} سؤال از رونوشت ذخیره‌شده ساخته شد؛ نمره یا معیار تشریحیِ غایب حدس زده نشده است.`,
      variant: "success",
    });
  };

  return (
    <section className="question-source-importer">
      <div className="question-source-heading">
        <div>
          <h3><ScanText size={19} />خواندن سؤال و کلید از برگه <span className="optional-label">اختیاری</span></h3>
          <p>سؤال‌ها و کلید را جدا یا با هم اضافه کنید؛ برای خواندن و ذخیرهٔ خود کلید، فایل سؤال لازم نیست. عکس پاسخ‌نامهٔ تستی با گزینه‌های سیاه‌شده یا علامت‌گذاری‌شده هم پذیرفته می‌شود.</p>
        </div>
        <span className="badge badge-neutral">هر فایل تا {MAX_FILE_SIZE_LABEL}</span>
      </div>
      <div
        className={`question-source-dropzone ${dragActive ? "drag-active" : ""}`}
        onDragOver={(event) => { event.preventDefault(); setDragActive(true); }}
        onDragLeave={() => setDragActive(false)}
        onDrop={onDrop}
      >
        <input ref={inputRef} type="file" hidden multiple accept={ACCEPTED_FILE_EXTENSIONS} onChange={onInput} />
        <UploadCloud size={24} />
        <div className="question-source-dropzone-copy"><strong>عکس بگیرید یا برگه‌ها را انتخاب کنید</strong><span>نقش هر فایل با دکمهٔ انتخاب خودکار مشخص می‌شود.</span></div>
        <div className="question-source-upload-actions">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => chooseFiles("questions")}><FileText size={16} />افزودن سؤال‌ها</button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => chooseFiles("answers")}><KeyRound size={16} />افزودن عکس/PDF کلید</button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => chooseFiles("combined")}><UploadCloud size={16} />سؤال و کلید در یک فایل</button>
        </div>
      </div>
      <p className="question-source-limit">پسوندهای مجاز: {ACCEPTED_FILE_LABEL}؛ حداکثر ۳۰ فایل و بدون سقف شمار صفحهٔ PDF. حجم هر فایل و محدودیت فنی سرویس‌دهنده برقرار است. سؤال خوانایی که نمره‌اش در برگه نیست در پیش‌نویس می‌ماند و برای تعیین نمره علامت می‌خورد؛ بخش‌های ناخوانا جداگانه گزارش می‌شوند. فایل رهاشده در کادر نقش «سؤال و کلید با هم» می‌گیرد و بعداً قابل تغییر است.</p>

      {sources.length ? <div className="question-source-list">
        {sources.map((source, index) => <article className="question-source-file" key={source.id}>
          <span className="question-source-icon">{source.type === "application/pdf" ? <FileText size={18} /> : <FileImage size={18} />}</span>
          <div className="question-source-file-name"><strong>{faNumber(index + 1)}. {source.name}</strong><small>{formatBytes(source.size)}</small></div>
          <label className="question-source-role"><span>نقش فایل</span><select className="select" value={source.kind} disabled={busy} onChange={(event) => updateSources(sources.map((item) => item.id === source.id ? { ...item, kind: event.target.value as QuestionSourceKind } : item))}><option value="combined">سؤال و کلید با هم</option><option value="questions">فقط سؤال</option><option value="answers">فقط کلید / پاسخ معلم</option></select></label>
          <div className="question-source-actions"><button type="button" className="icon-button" onClick={() => previewSource(source)} title="مشاهدهٔ برگه" aria-label={`مشاهدهٔ ${source.name}`}><Eye size={16} /></button><button type="button" className="icon-button danger-hover" disabled={busy} onClick={() => removeSource(source)} title="حذف برگه" aria-label={`حذف ${source.name}`}><Trash2 size={16} /></button></div>
        </article>)}
      </div> : <p className="question-source-empty">می‌توانید فقط فایل کلید را وارد کنید؛ اگر برگهٔ سؤال موجود نباشد، سؤال‌های شماره‌دار از روی کلید ساخته می‌شوند و صورت سؤال یا بارم نامشخص حدس زده نمی‌شود.</p>}

      {answerKeyOnly && !answerKeyDraft ? <div className="notice notice-info question-key-only-state"><KeyRound size={18} /><div><strong>حالت کلید جدا</strong><p>{questionMapReady ? "سؤال‌ها و گزینه‌ها کامل‌اند؛ پاسخ، نمرهٔ صریح و معیارهای بارم با شمارهٔ چاپ‌شده وصل می‌شوند." : "برگهٔ سؤال لازم نیست؛ از شماره‌های کلید پیش‌نویس ساخته می‌شود. متن و گزینه‌های غایب حدس زده نمی‌شوند و نمرهٔ نامشخص یا پاسخ تشریحیِ بی‌معیار برای بررسی معلم می‌ماند."} علامت‌های مبهم یا چندگانه نیز حدس زده نمی‌شوند.</p></div></div> : null}
      {answerKeyDraft && !questionCount ? <div className="notice notice-warning question-key-only-state"><AlertTriangle size={18} /><div><strong>کلید مستقل ذخیره شده؛ هنوز سؤال قابل‌تصحیح ساخته نشده است</strong><p>برگهٔ سؤال لازم نیست؛ از دکمهٔ «ساخت سؤال‌ها از کلید ذخیره‌شده» استفاده کنید یا سؤال‌ها را دستی وارد کنید. متن سؤال یا گزینهٔ غایب حدس زده نمی‌شود، نمره فقط از روی عدد صریح ثبت می‌شود و پاسخ تشریحیِ بدون معیار روشن نمرهٔ خودکار نمی‌گیرد و برای تصمیم معلم می‌ماند.</p></div></div> : null}
      {needsReview && reviewLimitations.length ? <div className="notice notice-warning question-source-limitations"><AlertTriangle size={18} /><div><strong>محدودیت‌های مهمِ همین پیش‌نویس</strong><ul>{reviewLimitations.map((limitation, index) => <li key={`${index}-${limitation}`}>{toReadablePlainText(limitation)}</li>)}</ul></div></div> : null}
      {!questionCount && !needsReview && importNotes.length ? <div className="notice notice-warning question-source-limitations"><AlertTriangle size={18} /><div><strong>نکته‌های مهمِ خواندن کلید</strong><ul>{summarizeQuestionDraftLimitations([], importNotes).map((limitation, index) => <li key={`${index}-${limitation}`}>{toReadablePlainText(limitation)}</li>)}</ul></div></div> : null}
      {answerKeyDraft ? <section className="answer-key-draft" aria-label="کلید مستقل ذخیره‌شده">
        <div className="answer-key-draft-heading">
          <div><strong><KeyRound size={16} />{generatedFromKey ? "پیش‌نویس سؤال‌ها از کلید ساخته شد" : "کلید مستقل ذخیره شد"}</strong><span>{faNumber(answerKeyDraft.answers.length)} ردیف · {answerKeyDraft.sourceNames.join("، ") || "منبع کلید"}</span></div>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onChange({ answerKeyDraft: undefined })}><Trash2 size={15} />پاک‌کردن</button>
        </div>
          <p>{generatedFromKey ? questionMapReady ? "این ردیف‌ها ابتدا از شماره‌های کلید ساخته شدند. صورت سؤال یا گزینه‌ای که در فایل نبود حدس زده نشد؛ متن‌هایی را که بعداً دستی وارد کرده‌اید هم‌اکنون ذخیره کنید. پاسخ تشریحیِ بدون معیار صریح و بارم نامشخص برای بررسی معلم می‌ماند." : "شماره‌ها، پاسخ‌های خوانده‌شده و نمره‌ها/معیارهای صریح از کلید به سؤال‌های پیش‌نویس تبدیل شدند. چون فایل صورت سؤال فرستاده نشده، متن سؤال یا گزینهٔ دیده‌نشده ساخته نشده است؛ برای پاسخ تشریحیِ بی‌معیار و بارم نامشخص، نمره حدس زده نمی‌شود و مورد به معلم ارجاع می‌شود." : "این رونوشت مستقل نگه داشته شده است. اگر سؤال‌ها را ندارید، از شماره‌های کلید پیش‌نویس سؤال ساخته می‌شود؛ اگر سؤال و گزینهٔ کامل دارید، همین فایل کلید را دوباره بخوانید تا بر اساس شماره به آن‌ها وصل شود. پاسخ، نمرهٔ کلِ صریح و معیارهای دیده‌شده حفظ می‌شوند."}</p>
        {canBuildQuestionsFromSavedKey ? <button type="button" className="btn btn-secondary answer-key-build-questions" disabled={busy} onClick={buildFromSavedKey}><ListPlus size={15} />ساخت سؤال‌ها از کلید ذخیره‌شده</button> : null}
        <div className="answer-key-draft-list">{answerKeyDraft.answers.map((entry, index) => <article className="answer-key-draft-row" key={`${entry.questionNumber}-${index}`}>
          <strong>سؤال {faNumber(entry.questionNumber)}</strong>
          <span>پاسخ: {toReadablePlainText(entry.answer.trim()) || (entry.selectedOptions.length ? `گزینهٔ ${entry.selectedOptions.map((item) => faNumber(item)).join("، ")}` : "پاسخ خوانا ثبت نشد")}</span>
          <small>{entry.maxScore === null ? "نمره در کلید درج نشده" : `نمره: ${faNumber(entry.maxScore)}`}</small>
          <small className={entry.complete && !entry.issues.length ? "answer-key-draft-complete" : "answer-key-draft-review"}>{entry.complete && !entry.issues.length ? "خوانا" : "نیازمند بررسی"}</small>
          {entry.rubric?.length ? <div className="answer-key-draft-rubric"><strong>بارم تفصیلی:</strong><ul>{entry.rubric.map((criterion, criterionIndex) => <li key={`${criterionIndex}-${criterion.label}`}>{toReadablePlainText(criterion.label)}{criterion.description ? ` — ${toReadablePlainText(criterion.description)}` : ""} · {faNumber(criterion.points)} نمره</li>)}</ul></div> : null}
          {entry.issues.length ? <small className="answer-key-draft-issues">{toReadablePlainText(entry.issues.join(" · "))}</small> : null}
        </article>)}</div>
      </section> : null}
      {busy && jobProgress ? <div className="notice notice-info question-source-progress"><LoaderCircle className="spin-icon" size={16} /><div><strong>{jobProgress.step}…</strong><p>هر تماس مدل تا ۱۰ دقیقه فرصت دارد؛ PDF بزرگ در چند دستهٔ پشت‌سرهم خوانده می‌شود و ممکن است بیشتر طول بکشد. تا وقتی این وضعیت فعال است دوباره نفرستید. بستن صفحه کار سرور را متوقف نمی‌کند و با بازگشت به همین آزمون می‌توانید وضعیت را بازیابی کنید.</p><small>{faNumber(jobProgress.seconds)} ثانیه گذشته</small></div></div> : null}
      {lastSentAt && !busy ? <div className="notice notice-info question-source-cost"><Info size={16} /><div><strong>این برگه‌ها همین حالا خوانده شدند</strong><p>اگر نتیجه نیامد، پیام خطای بالا را بخوانید؛ بعضی خطاها (مدل بدون پشتیبانی تصویر، کشور مبدأ، کلید) با فرستادن دوباره درست نمی‌شوند.</p></div></div> : null}
      {errorDetails.length ? <div className="notice notice-warning question-source-errors"><AlertTriangle size={18} /><div><strong>موارد نیازمند اصلاح در خواندن</strong><ul>{errorDetails.map((detail, index) => <li key={`${index}-${detail}`}>{detail}</li>)}</ul></div></div> : null}
      {technicalDiagnostic ? (
        <div className="notice notice-info question-source-diagnostic" dir="rtl">
          <div style={{ width: "100%" }}>
            <strong>علت فنی برای مدیر سامانه</strong>
            <pre dir="ltr" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "6px 0 0", fontSize: 12 }}>{technicalDiagnostic}</pre>
          </div>
        </div>
      ) : null}
      {importNotes.length ? <details className="question-source-warning-details"><summary><AlertTriangle size={15} />{faNumber(importNotes.length)} نکتهٔ خواندن ـ نمایش جزئیات</summary><ul>{importNotes.map((note, index) => <li key={`${index}-${note}`}>{toReadablePlainText(note)}</li>)}</ul></details> : null}

      <div className="question-source-footer">
        <p><CheckCircle2 size={15} />پیش‌نویس است، نه نمرهٔ نهایی؛ آن را با برگهٔ اصلی مقایسه کنید.</p>
        <div className="question-source-read-actions">
          {!answerKeyOnly && sources.some((source) => source.kind === "answers") ? <button type="button" className="btn btn-secondary" disabled={busy || sources.length > 30} onClick={() => void readSources(true)}><KeyRound size={17} />فقط خواندن کلید</button> : null}
          {busy ? <button type="button" className="btn btn-secondary" onClick={() => controllerRef.current?.abort()}><XCircle size={17} />لغو درخواست</button> : null}
          <button type="button" className="btn btn-primary" disabled={!sources.length || busy || sources.length > 30} onClick={() => void readSources()}>{busy ? <LoaderCircle className="spin-icon" size={17} /> : <ScanText size={17} />}{busy ? "در حال خواندن برگه‌ها…" : answerKeyOnly ? "خواندن کلید جدا" : "ساخت پیش‌نویس سؤال و کلید"}</button>
        </div>
      </div>
    </section>
  );
}
