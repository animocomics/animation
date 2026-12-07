/**
 * Draws sample answer sheets and uploads them into a running Nomreh instance, so the review screen
 * has a real paper to show instead of the "file missing" placeholder.
 *
 * The samples are rendered by the same headless Chromium the screenshot script uses, then posted to
 * `/api/files` exactly as the application's own uploader does (`lib/file-store.ts`), with the stored
 * ids the seeded workspace already points at (`stored-<student code>`).
 *
 *   node tools/sample-papers.cjs                       # against http://127.0.0.1:6501
 *   BASE=http://127.0.0.1:3112 node tools/sample-papers.cjs
 *
 * Requires a seeded workspace (`tools/demo-data.ts`) and a logged-in teacher account.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium: browser } = require("playwright-core");
const { default: chromium } = require("@sparticuz/chromium");

const BASE = process.env.BASE || "http://127.0.0.1:6501";
const ACCOUNT = { username: process.env.SHOT_USER || "teacher", password: process.env.SHOT_PASSWORD || "123456789" };
const LIB_PATH = process.env.CHROME_LIB_PATH || "";
const OUT = path.join(os.tmpdir(), "nomreh-sample-papers");

/* The five sheets the seeded mid-term exam expects, with the answers the seed graded. */
const papers = [
  { code: "4011201", name: "سارا محمدی", answers: ["ب — ۷", "۲x + ۳y = ۱۷ و x − y = ۱ ⇒ x = ۴ , y = ۳", "دامنه: x ≠ ۲", "نمودار سهمی، رأس (۱، ۳−)"] },
  { code: "4011202", name: "امیرحسین کریمی", answers: ["ب — ۷", "۲x + ۳y = ۱۷ و x − y = ۱ ⇒ x = ۴ , y = ۳", "دامنه: همهٔ اعداد حقیقی جز ۲", "رأس سهمی روی محور تقارن x = ۱"] },
  { code: "4011203", name: "نگار رستمی", answers: ["ب — ۷", "x = ۴ و y = ۳", "x ≠ ۲", "رسم نمودار با جدول مقادیر"] },
  { code: "4011204", name: "محمدرضا احمدی", answers: ["ب — ۷", "۲x + ۳y = ۱۷ / x − y = ۱", "دامنه: x ≠ ۲", "سهمی رو به بالا"] },
  { code: "4011205", name: "الهام صادقی", answers: ["ب — ۷", "x = ۴ , y = ۳ با حذف y", "دامنه: R − {۲}", "رأس (۱، ۳−) و محور x = ۱"] },
  { code: "4011206", name: "پویا نصیری", answers: ["ب — ۷", "جمع دو معادله ⇒ ۵x = ۲۰ ⇒ x = ۴", "x ≠ ۲", "نمودار در دو طرف محور تقارن"] },
  { code: "4011207", name: "فاطمه موسوی", answers: ["ب — ۷", "۳x + ۲y = ۱۲ …", "دامنه: x ≠ ۲", "سهمی، رأس …"] },
];

const questions = [
  "۱) اگر تابع f(x) = 2x − 3 باشد، مقدار f(5) کدام است؟",
  "۲) دستگاه معادلات زیر را حل کنید و مراحل را بنویسید: ۲x + ۳y = ۱۷ و x − y = ۱",
  "۳) دامنهٔ تابع f(x) = ۱ ÷ (x − ۲) را بنویسید.",
  "۴) نمودار تابع y = x² − ۲x − ۲ را رسم کنید و رأس را مشخص کنید.",
];

function pageHtml(paper) {
  const rows = questions
    .map(
      (question, index) => `
      <section class="question">
        <p class="prompt">${question}</p>
        <div class="answer">${paper.answers[index] || ""}</div>
      </section>`,
    )
    .join("");
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><style>
    @font-face { font-family: "Hand"; src: local("Vazirmatn"), local("Tahoma"); }
    * { box-sizing: border-box; }
    html, body { margin: 0; background: #fff; }
    .sheet {
      width: 860px; min-height: 1180px; padding: 54px 58px 70px; background: #fff;
      font-family: "Hand", Tahoma, sans-serif; color: #24312e; position: relative;
      background-image: repeating-linear-gradient(#fff 0 41px, #e8eef0 41px 42px);
      background-position: 0 262px;
    }
    .sheet::after {
      content: ""; position: absolute; inset: 0;
      box-shadow: inset 0 0 90px rgba(80, 96, 92, .06); pointer-events: none;
    }
    header { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; padding-bottom: 16px; border-bottom: 2px solid #d5dfdd; }
    .school { font-size: 16px; color: #5c6b67; }
    h1 { font-size: 25px; line-height: 1.55; margin: 8px 0 0; letter-spacing: -.2px; max-width: 520px; }
    .meta { text-align: left; font-size: 15px; color: #46534f; line-height: 1.9; white-space: nowrap; padding-top: 4px; }
    .identity { display: flex; gap: 26px; margin: 22px 0 8px; font-size: 19px; }
    .identity span { border-bottom: 1.5px dashed #b9c6c2; padding: 0 10px 5px; }
    .question { margin: 30px 0 26px; }
    .prompt { font-size: 17px; color: #414f4b; margin: 0 0 12px; padding-bottom: 4px; border-bottom: 1px solid #eef2f1; }
    .answer { font-size: 26px; line-height: 52px; letter-spacing: .2px; }
    .mark { position: absolute; font-size: 30px; color: #bc514f; transform: rotate(-9deg); }
  </style></head><body>
    <div class="sheet">
      <header>
        <div>
          <div class="school">دبیرستان نمونه · سال تحصیلی ۱۴۰۵–۱۴۰۶</div>
          <h1>آزمون میان‌ترم ریاضی ۱ — پایهٔ دهم ریاضی</h1>
        </div>
        <div class="meta">
          <div>مدت: ۹۰ دقیقه</div>
          <div>مجموع بارم: ۱۰</div>
          <div>تاریخ: ۹ آذر ۱۴۰۵</div>
        </div>
      </header>
      <div class="identity">
        <span>نام و نام خانوادگی: ${paper.name}</span>
        <span>شمارهٔ دانش‌آموزی: ${paper.code}</span>
      </div>
      ${rows}
      <div class="mark" style="bottom: 70px; left: 96px;">دیده شد</div>
    </div>
  </body></html>`;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const instance = await browser.launch({
    executablePath: await chromium.executablePath(),
    args: [...chromium.args, "--font-render-hinting=none"],
    headless: true,
    env: LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : process.env,
  });
  const context = await instance.newContext({ viewport: { width: 860, height: 1180 }, deviceScaleFactor: 2, locale: "fa-IR" });

  const login = await context.request.post(`${BASE}/api/auth/login`, { data: ACCOUNT });
  if (!login.ok()) throw new Error(`login failed: ${login.status()} ${await login.text()}`);

  const page = await context.newPage();
  for (const paper of papers) {
    await page.setContent(pageHtml(paper), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const file = path.join(OUT, `${paper.code}.jpg`);
    await page.screenshot({ path: file, type: "jpeg", quality: 88, fullPage: true });
    const upload = await context.request.post(`${BASE}/api/files`, {
      multipart: {
        id: `stored-${paper.code}`,
        file: { name: `برگه-${paper.code}.jpg`, mimeType: "image/jpeg", buffer: fs.readFileSync(file) },
      },
    });
    console.log(`stored-${paper.code}.jpg  ${Math.round(fs.statSync(file).size / 1024)} KB  upload ${upload.status()}`);
    if (!upload.ok()) throw new Error(`upload failed: ${await upload.text()}`);
  }

  await instance.close();
  console.log(`sample papers written to ${OUT}`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
