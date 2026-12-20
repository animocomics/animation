/**
 * Builds the two-page presentation PDF.
 *
 * Page one is the flow — what happens to a paper from the moment a test is set up to the moment a
 * report card comes out. Page two is everything around it: review and approval, the class numbers,
 * the roster, the admin space.
 *
 * Both pages are A4 landscape (297 × 210 mm), rendered from HTML by Chromium, so the file shows
 * full screen and prints one sheet per page. Every picture inside them is a real capture from the
 * running instance (`presentation/screenshots/`); the only drawn elements are the frame, the titles
 * and the explanations above each picture.
 *
 *   node presentation/build-screenshot-deck.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { chromium: browser } = require("playwright-core");
const { default: chromium } = require("@sparticuz/chromium");

const SHOTS = path.join(__dirname, "screenshots");
const OUT_DIR = __dirname;
const FONTS = path.join(__dirname, "fonts");
const BRAND_MARK = path.join(__dirname, "..", "public", "nomreh-mark.svg");
const BRAND_MARK_DATA = `data:image/svg+xml;base64,${fs.readFileSync(BRAND_MARK).toString("base64")}`;
const LIB_PATH = process.env.CHROME_LIB_PATH || "";

/* A4 landscape at 96 dpi. */
const PAGE = { width: 1123, height: 794 };

/*
 * Each page holds seven cards: four in the first row and three (a little wider) in the second.
 * `crop` describes the part of the capture to show, in CSS pixels of the page it came from, with
 * the same aspect as the card's picture area — otherwise the picture is cut twice, once by the crop
 * and once by `object-fit`.
 */
/* Crop aspect matches the card's picture area, so `object-fit: cover` has nothing left to cut: a
 * card in the three-across grid is about 2.3:1, the bottom band is about 1.7:1. */
const CROP_CARD = { width: 1150, height: 500 };
const CROP_BAND = { width: 1200, height: 390 };

const cards = {
  "06-grading-wizard": { x: 0, y: 92 },
  "09-wizard-questions": { x: 0, y: 92 },
  "10-wizard-upload": { x: 0, y: 92 },
  "10b-upload-list": { x: 0, y: 92 },
  "11-wizard-run": { x: 0, y: 92 },
  "13-knowledge": { x: 0, y: 92 },
  "00-login": { x: 0, y: 60, w: 1440, h: 917, cssWidth: 1440 },
  "12-report-card": { x: 0, y: 0, w: 900, h: 573, cssWidth: 900 },
  "04-review": { x: 0, y: 92 },
  "03-exam-detail": { x: 0, y: 92 },
  "05-reports": { x: 0, y: 92 },
  "01-dashboard": { x: 0, y: 92 },
  "02-exams": { x: 0, y: 92 },
  "07-classes": { x: 0, y: 92 },
  "14-settings": { x: 0, y: 92 },
  "08-admin": { x: 0, y: 92 },
};

const pageOne = {
  n: 1,
  eyebrow: "جریان کار",
  title: "از برگهٔ خام تا کارنامه",
  lead: "پنج گام تصحیح، دو خروجی و ورود به فضای کاری؛ هر تصویر از خود برنامه گرفته شده است.",
  flow: ["ساخت آزمون", "بارم و کلید", "بارگذاری برگه", "اجرای تصحیح", "بازبینی معلم", "گزارش و کارنامه"],
  cards: [
    {
      file: "06-grading-wizard",
      tag: "گام ۱",
      title: "ساخت آزمون و سیاست تصحیح",
      body: "عنوان، درس، کد و کلاس؛ حالت سریع، متعادل یا دقیق و آستانهٔ ارجاع به معلم.",
      shape: "card",
    },
    {
      file: "09-wizard-questions",
      tag: "گام ۲",
      title: "سؤال، کلید و بارم هر سؤال",
      body: "معیارهای نمره اینجا نوشته می‌شود؛ ورود دستی یا خواندن پیش‌نویس از عکس برگهٔ سؤال.",
      shape: "card",
    },
    {
      file: "10-wizard-upload",
      tag: "گام ۳",
      title: "بارگذاری برگه‌ها",
      body: "عکس یا PDF تا ۱۰۰ مگابایت، چند صفحه برای یک دانش‌آموز؛ فایل روی سرور همان حساب می‌ماند.",
      shape: "card",
    },
    {
      file: "10b-upload-list",
      tag: "گام ۳",
      title: "فهرست برگه‌ها",
      body: "یک ردیف برای هر دانش‌آموز با فایل و وضعیتش؛ چند صفحهٔ یک نفر در همان کارت.",
      shape: "card",
    },
    {
      file: "11-wizard-run",
      tag: "گام ۴",
      title: "اجرای تصحیح",
      body: "خلاصهٔ آزمون پیش از شروع؛ دو برگه هم‌زمان و ذخیرهٔ مستقل نتیجهٔ هر دانش‌آموز.",
      shape: "card",
    },
    {
      file: "13-knowledge",
      tag: "پشتیبان",
      title: "پایگاه دانش دست‌خط",
      body: "نمونهٔ واقعی دست‌نویس و واژه‌های همان برگه، برای تطبیق شکلی واژه‌ها بدون مصرف توکن.",
      shape: "card",
    },
  ],
  band: [
    {
      file: "12-report-card",
      tag: "خروجی",
      title: "کارنامهٔ چاپی",
      body: "نمرهٔ نهایی، نمرهٔ هر سؤال با توضیح، نقاط قوت و پیشنهاد بهبود — از پنجرهٔ چاپ خود برنامه.",
      shape: "band",
    },
    {
      file: "00-login",
      tag: "ورود",
      title: "ورود به فضای کاری",
      body: "سه نقش معلم، مدیر و پایگاه دانش؛ هر نقش فضای کاری جداگانهٔ خودش را دارد.",
      shape: "band",
    },
  ],
};

const pageTwo = {
  n: 2,
  eyebrow: "کنترل و نتیجه",
  title: "تأیید معلم، اعداد کلاس و مدیریت",
  lead: "هیچ نمره‌ای بدون تأیید معلم نهایی نمی‌شود؛ گزارش‌ها، فهرست کلاس و تنظیمات هم در همین فضای کاری‌اند.",
  flow: ["برگه و پیش‌نویس", "پرچم و تأیید", "پیگیری آزمون", "گزارش کلاس", "فهرست کلاس", "مدیریت سامانه"],
  cards: [
    {
      file: "04-review",
      tag: "بازبینی",
      title: "تصمیم با معلم",
      body: "برگهٔ اصلی، پیش‌نویس هر سؤال با میزان اعتماد، پرچم‌های هشدار و ثبت نمرهٔ نهایی.",
      shape: "card",
    },
    {
      file: "03-exam-detail",
      tag: "پیگیری",
      title: "وضعیت برگه‌های آزمون",
      body: "نمره، درصد، اعتماد و هشدار هر برگه در یک جدول؛ هر ردیف تا شواهد همان دانش‌آموز.",
      shape: "card",
    },
    {
      file: "05-reports",
      tag: "گزارش",
      title: "گزارش کلاس",
      body: "میانگین، نرخ قبولی، توزیع نمره و تحلیل سؤال‌به‌سؤال؛ خروجی CSV و چاپ کارنامه.",
      shape: "card",
    },
    {
      file: "01-dashboard",
      tag: "نمای کلی",
      title: "داشبورد معلم",
      body: "چهار عدد وضعیت کلاس و فهرست مواردی که تصمیم معلم لازم دارند، با دلیل هر مورد.",
      shape: "card",
    },
    {
      file: "02-exams",
      tag: "آزمون‌ها",
      title: "فهرست آزمون‌ها",
      body: "هر آزمون با کلاس، تعداد سؤال و برگه، و نوار پیشرفت تأیید نمره‌ها.",
      shape: "card",
    },
    {
      file: "07-classes",
      tag: "فهرست",
      title: "کلاس‌ها و دانش‌آموزان",
      body: "کلاس و اعضا، ورود CSV و کارنامهٔ تجمیعی؛ پایهٔ تطبیق هویت روی برگه.",
      shape: "card",
    },
  ],
  band: [
    {
      file: "14-settings",
      tag: "تنظیمات",
      title: "سیاست‌های تصحیح",
      body: "پیش‌فرض هر آزمون جدید، آستانهٔ ارجاع و تأیید الزامی معلم؛ نسخهٔ برنامه و مدیریت داده‌ها.",
      shape: "band",
    },
    {
      file: "08-admin",
      tag: "مدیریت",
      title: "مدیریت سامانه",
      body: "حساب‌ها، مصرف سرویس و انتخاب سرویس مدل؛ مدیر محتوای برگه‌ها را نمی‌بیند.",
      shape: "band",
    },
  ],
};

/* ---------- pictures ---------- */

const cropCache = new Map();

function sourcePath(file) {
  const full = path.join(SHOTS, `${file}.png`);
  if (!fs.existsSync(full)) throw new Error(`missing capture: ${full}`);
  return full;
}

async function cropped(page, file, shape) {
  const box = shape === "band" ? CROP_BAND : CROP_CARD;
  const spot = cards[file] || { x: 0, y: 0 };
  const cssWidth = spot.cssWidth || 1440;
  /* A card may carry its own box; otherwise the shared box for its shape is used. */
  const frame = spot.w ? { width: spot.w, height: spot.h } : box;
  const key = `${file}:${shape}`;
  if (cropCache.has(key)) return cropCache.get(key);
  const source = `data:image/png;base64,${fs.readFileSync(sourcePath(file)).toString("base64")}`;
  const dataUrl = await page.evaluate(async ({ source, cssWidth, spot, box }) => {
    const img = new Image();
    img.src = source;
    await img.decode();
    const scale = img.naturalWidth / cssWidth;
    /* Keep the window inside the capture: a crop that runs off the edge would paste blank pixels
     * into the card. */
    const cssHeight = img.naturalHeight / scale;
    const x = Math.max(0, Math.min(spot.x, cssWidth - box.width));
    const y = Math.max(0, Math.min(spot.y, cssHeight - box.height));
    spot = { x, y };
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(box.width * scale);
    canvas.height = Math.round(box.height * scale);
    canvas.getContext("2d").drawImage(
      img,
      spot.x * scale, spot.y * scale, box.width * scale, box.height * scale,
      0, 0, canvas.width, canvas.height,
    );
    return canvas.toDataURL("image/png");
  }, { source, cssWidth, spot, box: frame });
  cropCache.set(key, dataUrl);
  if (process.env.DUMP_CROPS) fs.writeFileSync(path.join(process.env.DUMP_CROPS, `${file}-${shape}.png`), Buffer.from(dataUrl.split(",")[1], "base64"));
  return dataUrl;
}

function fontFaces() {
  const face = (file, weight) =>
    `@font-face{font-family:"Vazirmatn";src:url("data:font/ttf;base64,${fs.readFileSync(path.join(FONTS, file)).toString("base64")}") format("truetype");font-weight:${weight};font-display:block}`;
  return [face("Vazirmatn-Regular.ttf", 400), face("Vazirmatn-Medium.ttf", 500), face("Vazirmatn-Bold.ttf", 700), face("Vazirmatn-Black.ttf", 900)].join("\n");
}

/* ---------- markup ---------- */

function cardHtml(item) {
  /* `band` is a layout class for the bottom strip; the shape only decides the crop aspect, so it
   * must not be reused as the figure's own class name. */
  return `<figure class="card">
    <div class="shot"><img src="${item.source}" alt="${item.title}"><span class="tag">${item.tag}</span></div>
    <figcaption><h3>${item.title}</h3><p>${item.body}</p></figcaption>
  </figure>`;
}

function pageBody(page, lead, note) {
  const flow = page.flow
    .map((label, index) => `<span class="node${index === page.flow.length - 1 ? " out" : ""}"><em>${index + 1}</em>${label}</span>`)
    .join('<span class="sep"></span>');
  return `<div class="page" id="page-${page.n}">
    <header class="head">
      <div class="row">
        <div>
          <span class="eyebrow"><i></i>${page.eyebrow}</span>
          <h1>${page.title}</h1>
          <p>${lead}</p>
        </div>
        <div class="brand"><span><img src="${BRAND_MARK_DATA}" alt=""></span><div>نمره<small>دستیار تصحیح آزمون</small></div></div>
      </div>
    </header>
    <div class="flow"><b>مسیر</b><div class="track">${flow}</div></div>
    <main class="grid">${page.cards.map(cardHtml).join("\n")}</main>
    <section class="band">${page.band.map(cardHtml).join("\n")}</section>
    <footer class="foot"><span>${note}</span><span class="pg"><span>${page.n}</span>از ۲ · نمره — نمای کار پلتفرم</span></footer>
  </div>`;
}

function styles(print) {
  return `
  ${fontFaces()}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:"Vazirmatn",Tahoma,sans-serif;color:#18332f;background:#f5f7f4;-webkit-font-smoothing:antialiased}
  .page{width:${PAGE.width}px;height:${PAGE.height}px;position:relative;overflow:hidden;display:flex;flex-direction:column;background:#f5f7f4}

  .head{background:linear-gradient(120deg,#0d322d 0%,#123e37 58%,#147d6f 100%);color:#fff;padding:14px 26px 12px;position:relative;overflow:hidden;flex:0 0 auto}
  .head::after{content:"";position:absolute;width:340px;height:340px;border-radius:50%;left:-110px;top:-150px;background:radial-gradient(circle,rgba(199,237,156,.22),transparent 66%)}
  .head .row{display:flex;align-items:center;justify-content:space-between;gap:16px;position:relative;z-index:1}
  .eyebrow{display:inline-flex;align-items:center;gap:7px;font-size:10px;font-weight:600;color:#c7ed9c;background:rgba(199,237,156,.13);border:1px solid rgba(199,237,156,.3);border-radius:999px;padding:3px 10px}
  .eyebrow i{width:5px;height:5px;border-radius:50%;background:#c7ed9c}
  .head h1{font-size:24px;font-weight:900;line-height:1.35;margin:5px 0 2px;position:relative;z-index:1}
  .head p{font-size:11px;line-height:1.8;color:#d5e6df;position:relative;z-index:1;max-width:880px}
  .brand{display:flex;align-items:center;gap:8px;font-weight:900;font-size:18px;white-space:nowrap}
  .brand span{width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center}
  .brand span img{display:block;width:100%;height:100%;object-fit:contain}
  .brand small{display:block;font-size:9.5px;font-weight:500;color:#c7ed9c;margin-top:2px}

  .flow{display:flex;align-items:center;padding:6px 26px;background:#fff;border-bottom:1px solid #e3e9e5;flex:0 0 auto}
  .flow b{font-size:9.5px;color:#5d6f6a;font-weight:600;margin-left:10px;white-space:nowrap}
  .flow .track{display:flex;align-items:center;flex:1;gap:4px}
  .flow .node{display:flex;align-items:center;gap:5px;font-size:9.5px;color:#123e37;font-weight:600;background:#f1f6f3;border:1px solid #e0e9e4;border-radius:999px;padding:3px 9px;white-space:nowrap}
  .flow .node em{width:14px;height:14px;border-radius:50%;background:#147d6f;color:#fff;font-style:normal;font-size:8.5px;display:inline-flex;align-items:center;justify-content:center}
  .flow .node.out{background:#e4f4ed;border-color:#bce6d5}
  .flow .node.out em{background:#123e37}
  .flow .sep{flex:1;height:1px;background:#dbe4df;min-width:6px}

  .grid{flex:1 1 auto;display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:minmax(0,1fr) minmax(0,1fr);gap:8px;padding:8px 14px 0;min-height:0}
  .band{flex:0 0 186px;display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:8px 14px 0}
  .band .card{flex-direction:row}
  .band .shot{flex:0 0 54%;width:54%;height:100%;min-height:0}
  .band figcaption{flex:1 1 auto;display:flex;flex-direction:column;justify-content:center;border-top:0;border-inline-end:1px solid #eef2ee;padding:8px 11px}
  .band figcaption h3{font-size:12.5px}
  .band figcaption p{font-size:9.2px;line-height:1.7}
  .card{display:flex;flex-direction:column;min-width:0;min-height:0;background:#fff;border:1px solid #dbe4df;border-radius:9px;overflow:hidden;box-shadow:0 8px 18px -16px rgba(18,62,55,.5)}
  /* The picture takes exactly the space the caption leaves. Absolute positioning keeps the image's
   * own aspect ratio from pushing the card past the page. */
  .shot{position:relative;flex:1 1 0;min-height:0;overflow:hidden;background:#eef2ee}
  /* A crop ends mid-page; a soft fade at the bottom edge makes that read as a window into the
   * screen instead of a torn line. */
  .shot::after{content:"";position:absolute;left:0;right:0;bottom:0;height:34px;background:linear-gradient(rgba(255,255,255,0),#fff);pointer-events:none}
  .shot img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
  .tag{position:absolute;top:5px;left:5px;background:rgba(13,50,45,.85);color:#c7ed9c;font-size:8px;font-weight:600;border-radius:999px;padding:2px 7px}

  figcaption{flex:0 0 auto;padding:6px 9px 7px;border-top:1px solid #eef2ee}
  figcaption h3{font-size:11px;font-weight:900;line-height:1.4;color:#123e37}
  figcaption p{font-size:8.8px;line-height:1.65;color:#5b6d68;margin-top:1px}


  .foot{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:14px;padding:6px 26px 7px;font-size:8.8px;color:#6b7d78}
  .foot b{color:#123e37;font-weight:700}
  .foot .pg{display:flex;align-items:center;gap:6px;font-weight:700;color:#123e37}
  .foot .pg span{width:15px;height:15px;border-radius:5px;background:#147d6f;color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:8.5px}

  ${print ? `@page{size:${PAGE.width}px ${PAGE.height}px;margin:0}
    html,body{width:auto;height:auto;background:#fff}
    .page{break-after:page;page-break-after:always}
    .page:last-child{break-after:auto;page-break-after:auto}` : ""}
  `;
}

function documentHtml(items, print = false) {
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><style>${styles(print)}</style></head><body>
  ${items.map((item) => pageBody(item.page, item.lead, item.note)).join("\n")}
  </body></html>`;
}

/* ---------- build ---------- */

(async () => {
  const instance = await browser.launch({
    executablePath: await chromium.executablePath(),
    args: chromium.args,
    headless: true,
    env: LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : process.env,
  });

  /* Crop every capture first, at the aspect its card will use. */
  const cropper = await instance.newPage();
  for (const page of [pageOne, pageTwo]) {
    for (const item of [...page.cards, ...page.band]) item.source = await cropped(cropper, item.file, item.shape);
  }
  await cropper.close();

  const items = [
    { page: { ...pageOne, n: 1 }, lead: pageOne.lead, note: "<b>دادهٔ نمونه:</b> سه کلاس، سه آزمون و ۱۵ برگه — همان چیزی که در نصب یک مدرسه دیده می‌شود." },
    { page: { ...pageTwo, n: 2 }, lead: pageTwo.lead, note: "<b>هر تصویر از خود برنامه گرفته شده است</b> — ورود با حساب معلم، بدون بازسازی رابط." },
  ];

  /* Optional layout report: LAYOUT=1 prints the box of every part of the first page. */
  if (process.env.LAYOUT) {
    const probe = await instance.newPage({ viewport: PAGE });
    await probe.setContent(documentHtml([items[0]]), { waitUntil: "load" });
    await probe.evaluate(() => document.fonts.ready);
    const report = await probe.evaluate(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.bottom), Math.round(r.height)]; };
      return {
        page: box(document.querySelector(".page")),
        head: box(document.querySelector(".head")),
        grid: box(document.querySelector(".grid")),
        foot: box(document.querySelector(".foot")),
        cards: [...document.querySelectorAll(".card")].map((card) => ({ card: box(card), shot: box(card.querySelector(".shot")), cap: box(card.querySelector("figcaption")) })),
      };
    });
    console.log(JSON.stringify(report, null, 1));
    await probe.close();
  }

  const page = await instance.newPage({ viewport: PAGE, deviceScaleFactor: 2 });
  for (const item of items) {
    await page.setContent(documentHtml([item]), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(200);
    const png = path.join(OUT_DIR, `nomreh-screenshots-page-${item.page.n}.png`);
    await page.screenshot({ path: png });
    console.log(`nomreh-screenshots-page-${item.page.n}.png  ${Math.round(fs.statSync(png).size / 1024)} KB`);
  }

  const printPage = await instance.newPage({ viewport: PAGE });
  await printPage.setContent(documentHtml(items, true), { waitUntil: "load" });
  await printPage.evaluate(() => document.fonts.ready);
  await printPage.waitForTimeout(200);
  const pdf = path.join(OUT_DIR, "nomreh-screenshots-deck.pdf");
  await printPage.pdf({ path: pdf, printBackground: true, margin: { top: "0", bottom: "0", left: "0", right: "0" } });
  console.log(`nomreh-screenshots-deck.pdf  ${Math.round(fs.statSync(pdf).size / 1024)} KB`);

  await instance.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
