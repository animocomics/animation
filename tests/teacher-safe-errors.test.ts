import test from "node:test";
import assert from "node:assert/strict";
import { teacherSafeError } from "../lib/server/teacher-safe-error";
import { providerFailureDiagnostic, scrubSecret } from "../lib/server/provider-failure-log";

const FORBIDDEN = /kaya|gemini|deepseek|openai|qwen|google\/|glm-[0-9]|gpt-[0-9]|z\.ai|minimax|inkling|mistral|UND_ERR|ECONN|ETIMEDOUT|sk-|Bearer|HTTP \d{3}|\d+\.\d+\.\d+\.\d+/i;

test("a teacher never sees the vendor, the model or a socket code", () => {
  const cases: unknown[] = [
    Object.assign(new Error("ارتباط با Kaya AI برای مدل deepseek/deepseek-v4.1-flash برقرار نشد."), { status: 502 }),
    Object.assign(new Error("UND_ERR_CONNECT_TIMEOUT"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }),
    Object.assign(new Error("کلید Kaya AI پذیرفته نشد؛ کلید را بررسی کنید."), { status: 400 }),
    Object.assign(new Error("اعتبار حساب Kaya AI کافی نیست."), { status: 402 }),
    Object.assign(new Error("Gemini rejected the request"), { code: "HTTP_500" }),
    new Error("upstream refused google/gemini-3.5-flash-lite"),
    new Error("request to qwen/qwen3-vl-plus failed"),
    new Error("glm-5.3-flash returned an unreadable response"),
    new Error("fetch failed"),
  ];
  for (const error of cases) {
    const safe = teacherSafeError(error);
    assert.ok(!FORBIDDEN.test(safe.error), `leaked detail: ${safe.error}`);
    assert.ok(safe.error.length > 10, "the teacher needs an actionable sentence");
    assert.equal(typeof safe.retryable, "boolean");
  }
});

test("upload limits stay visible because they concern the teacher's own file", () => {
  const tooBig = new Error("فایل «a.pdf» بزرگ‌تر از ۱۰۰ مگابایت است.");
  assert.match(teacherSafeError(tooBig).error, /۱۰۰ مگابایت/);
});

test("network failures are marked retryable and credit problems are not", () => {
  assert.equal(teacherSafeError(Object.assign(new Error("x"), { code: "ECONNRESET" })).retryable, true);
  assert.equal(teacherSafeError(Object.assign(new Error("اعتبار"), { status: 402 })).retryable, false);
});

test("a provider 400 is not falsely described as a missing global configuration", () => {
  const rejected = teacherSafeError(Object.assign(new Error("Kaya AI درخواست را نپذیرفت (HTTP 400); image input is unsupported"), { status: 400 }));
  assert.equal(rejected.code, "provider-request-rejected");
  assert.equal(rejected.retryable, false);
  assert.match(rejected.error, /درخواست خواندن این برگه را نپذیرفت/);
  assert.doesNotMatch(rejected.error, /تنظیم سرویس هوش مصنوعی سامانه کامل نیست/);
  assert.doesNotMatch(rejected.error, FORBIDDEN, "the safe explanation must not leak provider or HTTP details");
});

test("provider model-not-found and forbidden errors do not blame a saved key", () => {
  const missing = teacherSafeError(Object.assign(new Error("این مدل برای حساب شما پیدا نشد"), { status: 400, reason: "model-not-found" }));
  assert.equal(missing.code, "model-not-found");
  assert.match(missing.error, /مدل انتخاب‌شده/);
  const forbidden = teacherSafeError(Object.assign(new Error("OpenRouter requests refused (key is valid)"), { status: 400, reason: "forbidden" }));
  assert.equal(forbidden.code, "provider-access-refused");
  assert.match(forbidden.error, /درخواست خواندن این برگه را نپذیرفت/);
  assert.doesNotMatch(forbidden.error, /دسترسی.*معتبر نیست/);
});

test("a PDF that could not be opened and a PDF a model refused are different sentences", () => {
  /*
   * Both used to produce "این فایل PDF در سامانه قابل تبدیل به تصویر نبود…" — and that sentence was
   * wrong for the second case, where the conversion had *worked* and the model was the reason the
   * pages were refused. It cost a real debugging session: the message pointed at the teacher's file,
   * so the search went to the upload for a day while the actual cause was a build.
   */
  const unreadable = teacherSafeError(new Error("تبدیل PDF «a.pdf» به تصویر انجام نشد. فایل رمزدار، خراب یا غیراستاندارد است؛ نسخهٔ سالم و بدون رمز را دوباره بارگذاری کنید."));
  assert.equal(unreadable.code, "pdf-unreadable");
  assert.match(unreadable.error, /باز نشد/);
  assert.match(unreadable.error, /رمزدار/);

  /* A provider refusal for raw PDF means conversion did not happen; it is not evidence that the
   * API key or global provider configuration is missing. */
  const refused = teacherSafeError(new Error("مدل انتخاب‌شده PDF را نمی‌پذیرد؛ صفحه‌ها را به تصویر تبدیل کنید."));
  assert.equal(refused.code, "pdf-provider-needs-images");
  assert.match(refused.error, /PDF.*مستقیم نمی‌پذیرد/);
  assert.match(refused.error, /ناقص‌بودن کلید نیست/);
});

test("a host that ran out of memory is not reported as the teacher's corrupt file", () => {
  /*
   * The renderer used to answer every failure with "the file is encrypted, corrupt or non-standard",
   * including a `RangeError: Array buffer allocation failed` thrown while the machine was out of RAM.
   * That sentence is false in that case and sends the teacher to re-scan a file that is fine — seen
   * for real while proving a deploy archive on a busy host, where the same PDF rendered in 318 KB
   * once the memory was free. The status code matters too: 503 asks the client to retry, 400 tells
   * it never to.
   */
  const starved = teacherSafeError(
    Object.assign(new Error("حافظهٔ سرور برای تبدیل PDF «a.pdf» به تصویر کافی نبود. فایل خراب نیست؛ چند لحظه بعد دوباره تلاش کنید."), { status: 503 }),
  );
  assert.match(starved.error, /حافظه/);
  assert.doesNotMatch(starved.error, /خراب یا غیراستاندارد/);
  assert.equal(starved.retryable, true);
});

test("a crash in the pipeline is never shown to a teacher as a JavaScript error", () => {
  /*
   * Observed on a real `/api/grade` job: a model reply that was valid JSON but had no questions
   * produced `Cannot read properties of undefined (reading 'trim')` on the teacher's screen. The
   * fallback in teacherSafeError returned `message` unchanged, and that branch is reachable from any
   * wrong-shaped vendor reply — a normal failure mode, not an exotic one.
   *
   * A teacher cannot act on a stack fragment, cannot read it, and reasonably concludes their paper
   * was corrupted. The sentence must say what happened (the reply was unreadable), that the file is
   * fine, and that retrying is allowed.
   */
  const crashes = [
    "Cannot read properties of undefined (reading 'trim')",
    "Cannot read property 'length' of null",
    "x is not a function",
    "Cannot convert undefined or null to object",
    "ENOENT: no such file or directory, open '/var/www/data/uploads/x.pdf'",
  ];
  for (const message of crashes) {
    const safe = teacherSafeError(new Error(message));
    assert.ok(!/Cannot read|is not a function|ENOENT|undefined|null/i.test(safe.error), `leaked: ${safe.error}`);
    assert.match(safe.error, /خوانا نبود|تصحیح/);
    assert.equal(safe.retryable, true, "an unreadable reply is worth retrying");
    assert.equal(safe.code, "model-reply-unreadable");
  }

  /* A genuine sentence still survives the fallback untouched: the fix must not flatten every
   * message into one generic line, or the teacher loses the only specific advice they get. */
  const specific = teacherSafeError(new Error("تعداد صفحات این برگه از سقف تنظیم‌شده بیشتر است؛ آن را به دسته‌های کوچک‌تر تقسیم کنید."));
  assert.match(specific.error, /دسته‌های کوچک‌تر/);
});

test("the admin failure log scrubs every secret shape", () => {
  const dirty = "Authorization: Bearer sk-llm-abcdef123456 and AIzaSyABCDEFGHIJKLMNOP and Bearer eyJhbGciOi.abc.def";
  const clean = scrubSecret(dirty);
  assert.ok(!/sk-llm-|AIzaSy[A-Za-z0-9]{10}/.test(clean), `secret leaked: ${clean}`);
});

test("an administrator diagnostic keeps the real provider reason but redacts the configured key", () => {
  const error = Object.assign(new Error("GapGPT rejected image_url: image payload exceeds limit; token private-provider-token-123"), { status: 400 });
  const diagnostic = providerFailureDiagnostic(error, "private-provider-token-123", 600);
  assert.match(diagnostic, /GapGPT rejected image_url/);
  assert.match(diagnostic, /payload exceeds limit/);
  assert.match(diagnostic, /status=400/);
  assert.doesNotMatch(diagnostic, /private-provider-token-123/);
});
