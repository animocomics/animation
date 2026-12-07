/**
 * Builds the presentation deck around the real screenshots.
 *
 * For every capture it produces two things:
 *
 *   1. `presentation/deck/NN-*.png` — the screenshot inside a designed frame: a header panel with the
 *      step number, the page name and the explanation (the text sits *above* the image, as asked),
 *      and a footer strip naming the route the picture came from.
 *   2. The full deck as one long HTML page, rendered to `nomreh-screenshots-deck.png` and
 *      `nomreh-screenshots-deck.pdf` with `page.pdf()`, so it can be shown or printed.
 *
 * Nothing here redraws the product: the only thing drawn is the frame around a real capture.
 *
 *   node presentation/build-screenshot-deck.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { chromium: browser } = require("playwright-core");
const { default: chromium } = require("@sparticuz/chromium");

const ROOT = path.resolve(__dirname, "..");
const SHOTS = path.join(__dirname, "screenshots");
const DECK = path.join(__dirname, "deck");
const FONTS = path.join(__dirname, "fonts");
const LIB_PATH = process.env.CHROME_LIB_PATH || "";

/* Width of the framed image inside the deck, in CSS pixels (the captures are 2× this). */
const SHOT_WIDTH = 1440;

const slides = [
  {
    file: "00-login",
    kicker: "ورود",
    title: "ورود به فضای کاری",
    body:
      "سمت راست صفحه، کارکرد محصول در سه خط؛ سمت چپ، فرم ورود. حساب‌های اولیهٔ نصب (مدیر، معلم، پایگاه دانش) " +
      "زیر فرم فهرست شده‌اند و با یک کلیک نام کاربری را پر می‌کنند. سامانه خودش یادآوری می‌کند که رمز پیش‌فرض " +
      "پیش از استفادهٔ واقعی باید تغییر کند.",
    route: "/login",
  },
  {
    file: "01-dashboard",
    kicker: "نمای کلی",
    title: "داشبورد معلم",
    body:
      "پس از ورود، چهار عدد وضعیت کلی را می‌گوید: برگه‌های بارگذاری‌شده، تأییدشده، در انتظار بازبینی و میانگین " +
      "کلاس. ستون «منتظر نظر شما» مواردی را که تصمیم معلم لازم دارند با دلیل هر یک بالا می‌آورد؛ در این نمونه " +
      "انتساب مبهم هویت و دست‌خط ناخوانا.",
    route: "/",
  },
  {
    file: "02-exams",
    kicker: "آزمون‌ها",
    title: "فهرست آزمون‌ها",
    body:
      "هر کارت یک آزمون است با درس، کلاس، تعداد سؤال و برگه، و وضعیت جاری. نوار پیشرفت نسبت برگه‌های " +
      "تأییدشده را نشان می‌دهد؛ آزمونی که هنوز برگه‌ای ندارد همین را می‌گوید.",
    route: "/exams",
  },
  {
    file: "06-grading-wizard",
    kicker: "گام ۱ از ۴",
    title: "ساخت آزمون: مشخصات و سیاست تصحیح",
    body:
      "معلم عنوان، درس، کد یکتا و کلاس را وارد می‌کند و سیاست دقت را انتخاب می‌کند: سریع، متعادل یا دقیق. " +
      "آستانهٔ ارجاع را هم خودش با لغزنده تعیین می‌کند؛ هر موردی با اعتماد کمتر از این مقدار برای بازبینی " +
      "می‌ماند. تأیید نهایی نمره و ارسال فهرست هویت هم از همین‌جا روشن یا خاموش می‌شود.",
    route: "/grading",
  },
  {
    file: "09-wizard-questions",
    kicker: "گام ۲ از ۴",
    title: "سؤال‌ها، کلید و بارم تفصیلی",
    body:
      "بارم هر سؤال و معیارهای نمره اینجا نوشته می‌شود — همان چیزی که ارزیابی بر پایهٔ آن انجام می‌شود. معلم " +
      "می‌تواند سؤال و کلید را دستی وارد کند یا عکس و PDF برگهٔ سؤال را بدهد و پیش‌نویس قابل ویرایش بگیرد. " +
      "پیش‌نویس تا تأیید صریح معلم به مرحلهٔ بعد نمی‌رود. جمع نمرات گوشهٔ کارت دیده می‌شود.",
    route: "/grading?exam=…&step=2",
  },
  {
    file: "10-wizard-upload",
    kicker: "گام ۳ از ۴",
    title: "بارگذاری برگه‌های دانش‌آموزان",
    body:
      "اینجا نقطهٔ ورودی کار است. فایل هر دانش‌آموز در کارت همان دانش‌آموز گذاشته می‌شود؛ عکس یا PDF، تا ۱۰۰ " +
      "مگابایت برای هر فایل، چند صفحه برای یک نفر. فایل‌ها روی سرور همان حساب می‌مانند و فقط برای همان " +
      "دانش‌آموز به مدل می‌روند. نام و کد از فهرست کلاس خوانده می‌شود، پس OCR جداگانه‌ای لازم نیست.",
    route: "/grading?exam=…&step=3",
  },
  {
    file: "10b-upload-list",
    kicker: "گام ۳ از ۴",
    title: "هر برگه در کارت دانش‌آموز خودش",
    body:
      "ادامهٔ همان صفحه، پایین‌تر: هر دانش‌آموز یک ردیف، با فایل برگه و وضعیتش. چند صفحهٔ یک نفر در همان " +
      "کارت جمع می‌شود، صفحهٔ اضافه هم از همان‌جا افزوده می‌شود. جمع بالای فهرست می‌گوید چند دانش‌آموز و چند " +
      "فایل آمادهٔ تصحیح است؛ اسم فایل‌ها را می‌توان ویرایش کرد تا جایی که لازم شد.",
    route: "/grading?exam=…&step=3",
  },
  {
    file: "11-wizard-run",
    kicker: "گام ۴ از ۴",
    title: "اجرای تصحیح و صف برگه‌ها",
    body:
      "پیش از شروع، خلاصهٔ آزمون، تعداد سؤال و معیار، تعداد برگه و سیاست تصحیح یک‌جا بازبینی می‌شود. با شروع، " +
      "دو برگه هم‌زمان پردازش می‌شود و خطای یک برگه بقیه را متوقف نمی‌کند؛ نتیجهٔ هر دانش‌آموز مستقل ذخیره " +
      "می‌شود. هیچ نمره‌ای خودکار نهایی نمی‌شود.",
    route: "/grading?exam=…&step=4",
  },
  {
    file: "04-review",
    kicker: "خروجی",
    title: "بازبینی: از پیش‌نویس تا نمرهٔ تأییدشده",
    body:
      "خروجی تصحیح اینجاست. سه ستون: برگهٔ اصلی با بزرگ‌نمایی و چرخش، پیش‌نویس هر سؤال با نمره و میزان اعتماد، " +
      "و ستون تصمیم معلم. موارد پرچم‌دار بالای ستون راست می‌آیند — در همین نمونه انتساب هویت با درصد اطمینان " +
      "و اعتماد پایین یک سؤال. نمره تا تأیید معلم موقت است.",
    route: "/review?exam=…",
  },
  {
    file: "03-exam-detail",
    kicker: "پیگیری",
    title: "جزئیات آزمون و وضعیت هر برگه",
    body:
      "نمرهٔ کل، حد قبولی، ردیف کارنامه و وضعیت تصحیح آزمون؛ پایین‌تر جدول برگه‌ها با ستون‌های نمره، درصد، " +
      "میزان اعتماد، هشدار و وضعیت. هر ردیف به برگه و شواهد همان دانش‌آموز باز می‌شود.",
    route: "/exams/exam-mid-10a",
  },
  {
    file: "05-reports",
    kicker: "خروجی",
    title: "گزارش و تحلیل کلاس",
    body:
      "میانگین کلاس، نرخ قبولی، برگه‌های تأییدنشده و تعداد دانش‌آموزان؛ توزیع نمره در بازه‌های درصدی، " +
      "جمع‌بندی «قابل اقدام» با بهترین و دشوارترین سؤال، و تحلیل سؤال‌به‌سؤال. خروجی CSV و چاپ کارنامه از " +
      "همین صفحه گرفته می‌شود.",
    route: "/reports",
  },
  {
    file: "12-report-card",
    kicker: "خروجی",
    title: "کارنامهٔ چاپی دانش‌آموز",
    body:
      "همان کارنامه‌ای که دکمهٔ «چاپ کارنامه» تولید می‌کند: نمرهٔ نهایی، خلاصهٔ ارزیابی، نمرهٔ هر سؤال با " +
      "توضیح، نقاط قوت و پیشنهاد بهبود. این تصویر از پنجره‌ای گرفته شده که خود برنامه ساخت، نه از یک طرح " +
      "جدید.",
    route: "پنجرهٔ چاپ برنامه",
    card: true,
  },
  {
    file: "07-classes",
    kicker: "فهرست",
    title: "کلاس‌ها و دانش‌آموزان",
    body:
      "سه کلاس نمونه و اعضای کلاس انتخاب‌شده. فهرست دانش‌آموزان دستی یا با ورود CSV/TXT/TSV ساخته می‌شود و " +
      "الگوی دانلود همان‌جاست؛ از همین صفحه کارنامهٔ کلاس و گزارش تجمیعی هم باز می‌شود.",
    route: "/classes",
  },
  {
    file: "08-admin",
    kicker: "مدیریت",
    title: "مدیریت سامانه",
    body:
      "فضای مدیر، جدا از فضای معلم: تعداد حساب‌ها، درخواست‌های هوش مصنوعی، توکن مصرف‌شده و میانگین زمان پاسخ؛ " +
      "سپس فهرست سرویس‌های مدل برای انتخاب سرویس‌دهنده. مدیر محتوای برگه‌ها و نمره‌ها را نمی‌بیند و همین " +
      "محدودیت پایین صفحه نوشته شده است.",
    route: "/admin",
  },
];

function fontFaces() {
  const face = (file, weight) =>
    `@font-face{font-family:"Vazirmatn";src:url("data:font/ttf;base64,${fs.readFileSync(path.join(FONTS, file)).toString("base64")}") format("truetype");font-weight:${weight};font-display:block}`;
  return [face("Vazirmatn-Regular.ttf", 400), face("Vazirmatn-Medium.ttf", 500), face("Vazirmatn-Bold.ttf", 700), face("Vazirmatn-Black.ttf", 900)].join("\n");
}

function baseStyles() {
  return `
  ${fontFaces()}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:"Vazirmatn",Tahoma,sans-serif;background:#eef2ee;color:#18332f;-webkit-font-smoothing:antialiased}
  .shot-img{display:block;width:100%;height:auto;border-radius:14px;border:1px solid #d4ddd8;background:#fff}
  .frame{background:#fff;border-radius:22px;border:1px solid #dbe4df;box-shadow:0 18px 40px -28px rgba(18,62,55,.45);overflow:hidden}
  .head{padding:34px 40px 30px;background:linear-gradient(135deg,#0d322d 0%,#123e37 55%,#147d6f 100%);color:#fff;position:relative;overflow:hidden}
  .head::after{content:"";position:absolute;width:420px;height:420px;border-radius:50%;left:-120px;top:-190px;background:radial-gradient(circle,rgba(199,237,156,.20),transparent 65%)}
  .kicker{display:inline-flex;align-items:center;gap:9px;font-size:15px;font-weight:600;letter-spacing:.2px;color:#c7ed9c;background:rgba(199,237,156,.12);border:1px solid rgba(199,237,156,.28);border-radius:999px;padding:6px 15px}
  .kicker i{width:7px;height:7px;border-radius:50%;background:#c7ed9c;display:inline-block}
  .head h2{font-size:40px;line-height:1.35;font-weight:900;margin:16px 0 12px;position:relative;z-index:1}
  .head p{font-size:21px;line-height:2;color:#dbeae3;max-width:1080px;position:relative;z-index:1;font-weight:400}
  .shot{padding:26px 26px 0;background:#f8faf8}
  .shot-crop{overflow:hidden;border-radius:14px}
  .shot-crop.cropped{max-height:760px;mask-image:linear-gradient(#000 88%,transparent)}
  .foot{display:flex;justify-content:space-between;align-items:center;gap:18px;padding:18px 30px 22px;background:#f8faf8;color:#5d6f6a;font-size:15px}
  .foot .route{font-family:"Vazirmatn",monospace;direction:ltr;background:#fff;border:1px solid #e3e9e5;border-radius:8px;padding:5px 12px;color:#123e37;font-weight:500}
  .foot .brand{display:flex;align-items:center;gap:9px;font-weight:700;color:#123e37}
  .foot .brand span{width:22px;height:22px;border-radius:7px;background:#147d6f;color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:13px}
  `;
}

function frameHtml(slide, index) {
  const file = path.join(SHOTS, `${slide.file}.png`);
  if (!fs.existsSync(file)) throw new Error(`missing capture: ${file}`);
  const data = fs.readFileSync(file).toString("base64");
  return `<article class="frame" id="slide-${index}">
    <header class="head">
      <span class="kicker"><i></i>${slide.kicker}</span>
      <h2>${slide.title}</h2>
      <p>${slide.body}</p>
    </header>
    <div class="shot"><div class="shot-crop${slide.crop ? " cropped" : ""}"><img class="shot-img" src="data:image/png;base64,${data}" alt="${slide.title}"></div></div>
    <footer class="foot"><span class="brand"><span>✓</span>نمره</span><span class="route">${slide.route}</span></footer>
  </article>`;
}

(async () => {
  fs.mkdirSync(DECK, { recursive: true });
  const instance = await browser.launch({
    executablePath: await chromium.executablePath(),
    args: chromium.args,
    headless: true,
    env: LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : process.env,
  });
  const page = await instance.newPage({ viewport: { width: 1520, height: 1200 }, deviceScaleFactor: 2 });

  /* One framed image per slide, the unit a slide deck or a chat message can use on its own. */
  for (const [index, slide] of slides.entries()) {
    await page.setContent(`<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><style>${baseStyles()}
      body{padding:28px;background:#eef2ee}.frame{width:${SHOT_WIDTH + 52}px}</style></head><body>${frameHtml(slide, index)}</body></html>`, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const frame = await page.$(".frame");
    /* Element screenshots of a box taller than the viewport come back clipped, so grow the window
     * to the frame before taking the picture. */
    const box = await frame.boundingBox();
    await page.setViewportSize({ width: 1520, height: Math.ceil(box.height + 90) });
    await page.waitForTimeout(150);
    const file = path.join(DECK, `${slide.file}.png`);
    await frame.screenshot({ path: file });
    console.log(`deck/${path.basename(file)}  ${Math.round(fs.statSync(file).size / 1024)} KB`);
  }

  /* The whole deck, for presenting and for printing. */
  const parts = slides.map(frameHtml).join("\n");
  await page.setContent(`<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><style>${baseStyles()}
    body{padding:44px;display:flex;flex-direction:column;gap:38px;background:#eef2ee}
    .frame{width:${SHOT_WIDTH + 52}px;margin:0 auto}
    .cover{background:linear-gradient(140deg,#0d322d,#123e37 60%,#147d6f);color:#fff;border-radius:24px;padding:64px 60px;width:${SHOT_WIDTH + 52}px;margin:0 auto}
    .cover h1{font-size:58px;font-weight:900;line-height:1.3;margin-bottom:18px}
    .cover p{font-size:23px;line-height:2;color:#dbeae3;max-width:1000px}
    .cover .tag{display:inline-flex;gap:10px;align-items:center;background:rgba(199,237,156,.12);border:1px solid rgba(199,237,156,.3);color:#c7ed9c;border-radius:999px;padding:8px 18px;font-size:16px;font-weight:600;margin-bottom:26px}
  </style></head><body>
    <section class="cover">
      <span class="tag">تصاویر واقعی از نمرهٔ در حال اجرا با دادهٔ نمونه</span>
      <h1>نمره — نمای کار پلتفرم</h1>
      <p>پانزده تصویر از خود محصول، به ترتیب؛ از ورود و ساخت آزمون و بارگذاری برگه تا اجرای تصحیح، بازبینی معلم، گزارش کلاس و کارنامهٔ چاپی. هر تصویر با توضیح خودش آمده است.</p>
    </section>
    ${parts}
  </body></html>`, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);

  /* The combined image is an overview of the whole story, so it is written at 1× — at 2× it would be
   * a 20 MB PNG for no extra legibility. Each slide keeps its own full-resolution file. */
  const deckPage = await instance.newPage({ viewport: { width: 1560, height: 1200 }, deviceScaleFactor: 1 });
  await deckPage.setContent(await page.content(), { waitUntil: "load" });
  await deckPage.evaluate(() => document.fonts.ready);
  await deckPage.waitForTimeout(400);
  const deckPng = path.join(__dirname, "nomreh-screenshots-deck.png");
  await deckPage.screenshot({ path: deckPng, fullPage: true });
  const deckPdf = path.join(__dirname, "nomreh-screenshots-deck.pdf");
  await page.pdf({ path: deckPdf, width: "1520px", height: "1120px", printBackground: true, margin: { top: "0", bottom: "0", left: "0", right: "0" } });
  console.log(`nomreh-screenshots-deck.png  ${Math.round(fs.statSync(deckPng).size / 1024)} KB`);
  console.log(`nomreh-screenshots-deck.pdf  ${Math.round(fs.statSync(deckPdf).size / 1024)} KB`);

  await instance.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
