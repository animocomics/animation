// Keeps provider internals away from teachers.
//
// The grading and import routes used to hand ProviderError.message straight to the
// browser. Those messages name the vendor ("Kaya AI"), the model, HTTP statuses and
// socket codes. A teacher needs to know what to do; how the platform is wired is
// not their business, and a raw "UND_ERR_CONNECT_TIMEOUT" on a grading sheet looks
// like data corruption rather than an outage.
//
// The full message is still stored on the job row for the administrator, so
// nothing is lost for diagnosis.

export interface TeacherSafeError {
  error: string;
  /** True when retrying the same action may succeed (outage, quota, busy). */
  retryable: boolean;
  code: string;
}

const OUTAGE = "سرویس هوش مصنوعی موقتاً در دسترس نیست. برگه شما ذخیره شده است؛ چند دقیقهٔ دیگر دوباره تلاش کنید.";
const GREETING = "تنظیم سرویس هوش مصنوعی سامانه کامل نیست. به مدیر سامانه اطلاع دهید.";
const CREDIT = "سهمیهٔ سرویس هوش مصنوعی سامانه به پایان رسیده است. به مدیر سامانه اطلاع دهید.";
const BUSY = "سرویس هوش مصنوعی شلوغ است. چند لحظهٔ دیگر دوباره تلاش کنید.";
const AUTH = "دسترسی سرویس هوش مصنوعی سامانه معتبر نیست. به مدیر سامانه اطلاع دهید.";

function codeOf(error: unknown): string {
  const value = error as { code?: string; cause?: { code?: string }; status?: number; name?: string } | undefined;
  if (value?.cause?.code) return String(value.cause.code);
  if (value?.code) return String(value.code);
  if (value?.name === "TimeoutError") return "ETIMEDOUT";
  if (value?.status) return `HTTP_${value.status}`;
  return "";
}

const NETWORK_CODES = /^(UND_ERR_|ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNRESET|EACCES)/;

/** Maps any error thrown by a provider call to something safe for a teacher. */
export function teacherSafeError(error: unknown): TeacherSafeError {
  const code = codeOf(error);
  const message = error instanceof Error ? error.message : "";
  const reason = (error as { reason?: string } | undefined)?.reason || "";
  // Persian wording differs by zero-width non-joiners between files written at
  // different times, and an exact match on prose silently failed once already.
  // Normalise the invisible character away before any text comparison.
  const plain = message.replace(/\u200c/g, "");

  // Size and content limits are actionable for the teacher: they concern their own
  // upload and contain no provider detail.
  if (/بزرگ‌تر از ۱۰۰ مگابایت/.test(message)) {
    return { error: message, retryable: false, code: "file-too-large" };
  }
  if (/حجم تصاویر صفحات پس از آماده‌سازی/.test(message)) {
    return { error: message, retryable: false, code: "prepared-too-large" };
  }
  /* A PDF that pdf.js could not open is the teacher's own file, and "send it as an image" is real advice
   * there. A PDF that *was* readable but was refused because the selected model wants pages as images is
   * a configuration problem: telling the teacher to re-save their file would send them to fix the wrong
   * thing, and the sentence they got said "conversion failed" about a conversion that had worked. */
  if (/PDF/.test(plain) && /تبدیل/.test(plain)) {
    /* The host ran out of room while rendering — the file is fine and retrying is the answer. This has
     * to be tested before the "unreadable" branch, because both sentences contain "تبدیل" and "PDF";
     * ordering is the whole fix. */
    if (/حافظه|سرور/.test(plain)) {
      return { error: "سرور در این لحظه حافظهٔ کافی برای تبدیل این برگه نداشت. فایل شما سالم است؛ چند لحظهٔ دیگر دوباره تلاش کنید یا برگه را به دسته‌های کوچک‌تر تقسیم کنید.", retryable: true, code: "pdf-host-memory" };
    }
    if (/کامل نصب نشده|مدیر سامانه/.test(plain)) {
      return { error: GREETING, retryable: false, code: "pdf-runtime-incomplete" };
    }
    if (/رمزدار|خراب|غیراستاندارد|انجام نشد/.test(plain)) {
      return { error: "این فایل PDF در سامانه باز نشد؛ ممکن است رمزدار یا خراب باشد. نسخهٔ سالم را دوباره بارگذاری کنید یا همان برگه را عکس بگیرید.", retryable: false, code: "pdf-unreadable" };
    }
    return { error: GREETING, retryable: false, code: "pdf-provider-needs-images" };
  }

  if (NETWORK_CODES.test(code) || /برقرار نشد|timeout|فتیله|ارتباط/.test(message)) {
    return { error: OUTAGE, retryable: true, code: code || "network" };
  }
  // A model that cannot see the pages is a configuration mistake, and saying so is
  // the difference between "the app is broken" and "pick a vision model".
  if (reason === "model-without-vision") {
    return {
      error: "مدل انتخاب‌شدهٔ سامانه تصویر برگه را نمی‌خواند، بنابراین خواندن سؤال یا تصحیح با آن ممکن نیست. مدیر سامانه باید یک مدل تصویری انتخاب کند؛ فرستادن دوباره چیزی را عوض نمی‌کند.",
      retryable: false,
      code: "model-without-vision",
    };
  }
  // A country block is not an outage and not a credit problem: retrying is futile
  // and uselessly billed, so a teacher must be told to stop, not to wait.
  if (/User location is not supported|از نظر کشور مبدأ/.test(message)) {
    return {
      error: "سرویس هوش مصنوعی انتخاب‌شده درخواست این سرور را از نظر کشور مبدأ نمی‌پذیرد. با تغییر کلید یا دوباره فرستادن حل نمی‌شود؛ مدیر سامانه باید سرویس‌دهنده یا مسیر خروجی را عوض کند.",
      retryable: false,
      code: "region-blocked",
    };
  }
  // The model is configured but cannot see. Telling a teacher "the service is not
  // fully configured" is both false and useless; the sheet will never be read with
  // this model, and only the administrator can change it.
  if (reason === "vision-required" || /مدل انتخابشده تصویر نمیپذیرد|تصویر نمیپذیرد \(مدل متنی|مدل متنی است\)/.test(plain)) {
    return {
      error: "مدل هوش مصنوعی انتخاب‌شده در سامانه نمی‌تواند تصویر برگه را بخواند (مدل متنی است). ارسال دوباره کمکی نمی‌کند؛ به مدیر سامانه اطلاع دهید تا مدل بینایی انتخاب کند یا سؤال‌ها را دستی وارد کنید.",
      retryable: false,
      code: "vision-required",
    };
  }
  if (code === "HTTP_402" || /اعتبار/.test(message)) return { error: CREDIT, retryable: false, code: "credit" };
  if (code === "HTTP_401" || code === "HTTP_403" || /کلید/.test(message)) return { error: AUTH, retryable: false, code: "auth" };
  if (code === "HTTP_429" || /سقف درخواست/.test(message)) return { error: BUSY, retryable: true, code: "busy" };
  if (code.startsWith("HTTP_4") || code === "HTTP_400" || code === "HTTP_404") {
    return { error: GREETING, retryable: false, code: code };
  }
  if (code.startsWith("HTTP_5") || /HTTP 5\d\d/.test(message)) return { error: OUTAGE, retryable: true, code: code };

  // Anything else that smells like a provider or transport failure.
  if (/Kaya|Gemini|DeepSeek|OpenAI|Z\.AI|MiniMax|Inkling|Mistral|مدل /.test(message)) {
    return { error: GREETING, retryable: false, code: code || "provider" };
  }
  return { error: message || "این عملیات کامل نشد. لطفاً دوباره تلاش کنید.", retryable: true, code: code || "unknown" };
}

/** True when the caller is the administrator, who may see the full message. */
export function isAdminRole(role: string | undefined): boolean {
  return role === "admin";
}
