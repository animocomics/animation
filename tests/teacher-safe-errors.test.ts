import test from "node:test";
import assert from "node:assert/strict";
import { teacherSafeError } from "../lib/server/teacher-safe-error";
import { scrubSecret } from "../lib/server/provider-failure-log";

const FORBIDDEN = /kaya|gemini|deepseek|openai|z\.ai|minimax|inkling|mistral|UND_ERR|ECONN|ETIMEDOUT|sk-|Bearer|HTTP \d{3}|\d+\.\d+\.\d+\.\d+/i;

test("a teacher never sees the vendor, the model or a socket code", () => {
  const cases: unknown[] = [
    Object.assign(new Error("ارتباط با Kaya AI برای مدل deepseek/deepseek-v4.1-flash برقرار نشد."), { status: 502 }),
    Object.assign(new Error("UND_ERR_CONNECT_TIMEOUT"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }),
    Object.assign(new Error("کلید Kaya AI پذیرفته نشد؛ کلید را بررسی کنید."), { status: 400 }),
    Object.assign(new Error("اعتبار حساب Kaya AI کافی نیست."), { status: 402 }),
    Object.assign(new Error("Gemini rejected the request"), { code: "HTTP_500" }),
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

  /* The provider refusing to take pages as images is a configuration fact, and the administrator is
   * the only one who can act on it: the teacher gets the neutral greeting, not a sentence blaming
   * their file. */
  const refused = teacherSafeError(new Error("مدل انتخاب‌شده PDF را نمی‌پذیرد؛ صفحه‌ها را به تصویر تبدیل کنید."));
  assert.equal(refused.code, "pdf-provider-needs-images");
  assert.doesNotMatch(refused.error, /PDF|فایل/);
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

test("the admin failure log scrubs every secret shape", () => {
  const dirty = "Authorization: Bearer sk-llm-abcdef123456 and AIzaSyABCDEFGHIJKLMNOP and Bearer eyJhbGciOi.abc.def";
  const clean = scrubSecret(dirty);
  assert.ok(!/sk-llm-|AIzaSy[A-Za-z0-9]{10}/.test(clean), `secret leaked: ${clean}`);
});
