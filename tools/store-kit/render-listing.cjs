/**
 * Renders the two documents a store submission needs — and a presentation sheet from the same
 * captures — into PDFs, from the real screenshots.
 *
 *   node tools/store-kit/render-listing.cjs --run /tmp/nomreh-store-run
 *
 * Input is the output of `capture-nomreh.cjs` + `build.cjs`:
 *
 *   <run>/raw/*.png            the phone captures the listing talks about
 *   <run>/store-out/google/*   the framed 1080×1920 store images
 *
 * Output, under `store-assets/nomreh/`:
 *
 *   nomreh-store-listing.pdf   3 pages: the listing text, then every store image with its caption
 *   nomreh-presentation.pdf    1 page: the teacher's whole flow on one sheet, for a meeting
 *   README.md                  what is in here, how to regenerate it, and which build it shows
 *
 * Why a PDF and not a screenshot dump: a store submission is a form with fields, and the people who
 * approve it read documents. The text file is written to be pasted field by field, and every picture
 * in it is the exact file that gets uploaded — not a different rendering of the same screen.
 */
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./chromium.cjs");

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const ROOT = path.join(__dirname, "..", "..");
const RUN = path.resolve(flag("run", path.join(ROOT, "store-assets", "nomreh", "run")));
const OUT = path.resolve(flag("out", path.join(ROOT, "store-assets", "nomreh")));
const FONTS = path.join(ROOT, "presentation", "fonts");
const BRAND_MARK = path.join(ROOT, "public", "nomreh-mark.svg");
const BRAND_MARK_DATA = `data:image/svg+xml;base64,${fs.readFileSync(BRAND_MARK).toString("base64")}`;
const ARON_LOGO = path.join(ROOT, "store-assets", "nomreh", "branding", "aron-logo.png");
const ARON_LOGO_DATA = `data:image/png;base64,${fs.readFileSync(ARON_LOGO).toString("base64")}`;
const TEMPLATE = path.join(__dirname, "listing-nomreh.html");
const LISTING_ONLY = argv.includes("--listing-only");

/** The presentation sheet: the flow, in the order a teacher does it, with one number per card. */
const FLOW = [
  { file: "02-new-exam.png", step: "۱", title: "آزمون را تعریف کنید", note: "مشخصات، بارم و کلید پاسخ؛ پیش‌نویس خودکار ذخیره می‌شود." },
  { file: "03-exam-questions.png", step: "۲", title: "بارم هر سؤال", note: "جمع بارم پیش از دیدن برگه‌ها بسته می‌شود." },
  { file: "04-upload.png", step: "۳", title: "برگه‌ها را وارد کنید", note: "عکس یا PDF؛ هر برگه به دانش‌آموز خودش." },
  { file: "05-run.png", step: "۴", title: "تصحیح اجرا می‌شود", note: "سؤال‌به‌سؤال، با بارم و معیار هر سؤال." },
  { file: "07-review-question.png", step: "۵", title: "معلم بازبینی می‌کند", note: "نمرهٔ پیشنهادی، اعتماد مدل و پاسخ دانش‌آموز کنار هم." },
  { file: "09-reports.png", step: "۶", title: "عددهای کلاس", note: "میانگین، توزیع نمره و سؤال‌های سخت." },
];

/** Replaces every `src`/`url()` that points at a local file with a data URI. */
function inlineAssets(html) {
  const data = (file) => {
    /* Two roots: the store images live in the output folder, the fonts in the deck folder. Both are
     * named relative to the template, which is what a person editing it types. */
    const full = path.isAbsolute(file)
      ? file
      : fs.existsSync(path.join(OUT, file))
        ? path.join(OUT, file)
        : fs.existsSync(path.join(FONTS, path.basename(file)))
          ? path.join(FONTS, path.basename(file))
          : path.join(__dirname, file);
    if (!fs.existsSync(full)) throw new Error(`missing asset for the listing: ${file}`);
    const type = full.endsWith(".png") ? "image/png" : full.endsWith(".svg") ? "image/svg+xml" : full.endsWith(".ttf") ? "font/ttf" : "application/octet-stream";
    return `data:${type};base64,${fs.readFileSync(full).toString("base64")}`;
  };
  return html
    .replace(/src="(?!data:)([^"]+)"/g, (_match, file) => `src="${data(file)}"`)
    .replace(/url\("(?!data:)([^"]+)"\)/g, (_match, file) => `url("${data(file)}")`);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function fontFaces() {
  const wanted = [
    ["Vazirmatn-Regular.ttf", 400],
    ["Vazirmatn-Bold.ttf", 700],
    ["Vazirmatn-Black.ttf", 900],
  ];
  return wanted
    .filter(([file]) => fs.existsSync(path.join(FONTS, file)))
    .map(
      ([file, weight]) =>
        `@font-face{font-family:"Vazirmatn";src:url("data:font/ttf;base64,${fs
          .readFileSync(path.join(FONTS, file))
          .toString("base64")}") format("truetype");font-weight:${weight};font-display:block}`,
    )
    .join("\n");
}

/** A4 landscape, the size of one printed handout. */
const SHEET = { width: 1123, height: 794 };

function presentationHtml(run) {
  const raw = (name) => `data:image/png;base64,${fs.readFileSync(path.join(RUN, "raw", name)).toString("base64")}`;
  /* Deliberately omit both the capture timestamp (sandbox time is unreliable) and a package version:
   * this PDF shows a browser capture, not a built APK, so a version number would be misleading. */
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><style>
${fontFaces()}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${SHEET.width}px;height:${SHEET.height}px;background:#fff;font-family:"Vazirmatn",Tahoma,sans-serif;color:#18332f}
.sheet{width:${SHEET.width}px;height:${SHEET.height}px;padding:34px 40px 26px;display:flex;flex-direction:column;background:#fff}
.top{direction:ltr;display:flex;align-items:flex-start;justify-content:space-between;border-bottom:2.5px solid #147d6f;padding-bottom:14px}
.partner{display:flex;align-items:center;gap:10px;direction:ltr;flex:0 0 auto}
.aron-logo{display:block;width:80px;height:66px;object-fit:contain;flex:none}
.meta{direction:rtl;text-align:right;white-space:nowrap;font-size:10.5px;color:#5d6f6a;line-height:1.7}
.brand{display:flex;align-items:center;gap:12px;direction:rtl;flex:0 1 auto;min-width:0}
.mark{width:38px;height:38px;display:grid;place-items:center;flex:none}
.mark img{display:block;width:100%;height:100%;object-fit:contain}
h1{font-size:26px;font-weight:900;letter-spacing:-.3px;white-space:nowrap}
.sub{font-size:12px;color:#5d6f6a;margin-top:3px}
.cards{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin-top:16px;align-items:start}
.card{display:flex;flex-direction:column;background:#f6f9f7;border:1px solid #dfe7e3;border-radius:12px;overflow:hidden}
/* Width-fitted, cropped at the bottom: a phone screen is 9:16 and a card is nearly square, so
   "cover" would slice the sides off — exactly where the Persian labels sit. */
.card .shot{height:300px;overflow:hidden;border-bottom:1px solid #dfe7e3;background:#fff}
.card img{width:100%;height:auto;display:block}
.card .text{padding:10px 10px 12px;flex:none}
.step{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:6px;background:#147d6f;color:#fff;font-size:11px;font-weight:700;margin-bottom:5px}
.card strong{display:block;font-size:12px;font-weight:700;line-height:1.55}
.card p{font-size:9.6px;color:#5d6f6a;line-height:1.6;margin-top:4px}
.facts{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:auto;margin-bottom:12px}
.facts div{background:#f2f8f5;border:1px solid #dfe7e3;border-radius:10px;padding:10px 13px}
.facts strong{display:block;font-size:11.5px;font-weight:700;margin-bottom:2px}
.facts span{font-size:9.6px;color:#5d6f6a;line-height:1.6}
.rule{margin-top:0;border-top:1px solid #dfe7e3;padding-top:10px;display:flex;justify-content:space-between;font-size:9.6px;color:#7d8c87}
</style></head><body>
<div class="sheet">
  <div class="top">
    <div class="partner">
      <img class="aron-logo" src="${ARON_LOGO_DATA}" alt="لوگوی آرون">
      <div class="meta">شش گام کار معلم<br>عکس از برنامهٔ در حال اجرا · دادهٔ نمونه</div>
    </div>
    <div class="brand">
      <span class="mark"><img src="${BRAND_MARK_DATA}" alt=""></span>
      <div><h1>نمره — از برگهٔ کاغذی تا نمرهٔ نهایی</h1><div class="sub">تصاویر از نسخهٔ در حال اجرا، با دادهٔ نمونه‌اند</div></div>
    </div>
  </div>
  <div class="cards">
    ${FLOW.map(
      (card) => `<div class="card"><div class="shot"><img src="${raw(card.file)}" alt=""></div><div class="text">
        <span class="step">${card.step}</span><strong>${escapeHtml(card.title)}</strong><p>${escapeHtml(card.note)}</p></div></div>`,
    ).join("\n    ")}
  </div>
  <div class="facts">
    <div><strong>تأیید معلم، شرط نهایی‌شدن</strong><span>نمرهٔ پیشنهادی مدل تا تأیید معلم نهایی نیست و تاریخچهٔ تغییرها می‌ماند.</span></div>
    <div><strong>سؤال‌به‌سؤال، نه یک عدد برای کل برگه</strong><span>هر سؤال بارم و معیار خودش را دارد و موارد کم‌اطمینان ارجاع داده می‌شوند.</span></div>
    <div><strong>پردازش و نگهداری داده</strong><span>فایل‌ها روی سرور محل استقرار می‌مانند؛ برای تصحیح، محتوای لازم به سرویس هوش مصنوعیِ پیکربندی‌شده فرستاده می‌شود.</span></div>
  </div>
  <div class="rule"><span>نمره فقط با تأیید معلم نهایی می‌شود؛ مقدار پیشنهادی مدل و اصلاح‌های معلم هر دو در تاریخچه می‌مانند.</span><span dir="ltr">ir.nomreh.app</span></div>
</div></body></html>`;
}

/**
 * A fixed-height A4 sheet with `overflow: hidden` silently eats whatever does not fit — the first
 * draft of this document lost its last three sections that way and still produced a plausible-looking
 * PDF. So every `.page` is measured before printing, and an overflowing one fails the build with the
 * section names, which is the only way anyone finds out.
 */
async function assertPagesFit(page) {
  const overflow = await page.evaluate(() => {
    const report = [];
    for (const sheet of document.querySelectorAll(".page")) {
      const limit = sheet.getBoundingClientRect().bottom - parseFloat(getComputedStyle(sheet).paddingBottom);
      const last = [...sheet.children].filter((child) => child.tagName !== "FOOTER").pop();
      if (!last) continue;
      const bottom = last.getBoundingClientRect().bottom;
      if (bottom > limit) {
        report.push({
          page: [...document.querySelectorAll(".page")].indexOf(sheet) + 1,
          overBy: Math.round(bottom - limit),
          sheetHeight: Math.round(sheet.getBoundingClientRect().height),
          lastTag: last.tagName,
          lastBottom: Math.round(bottom),
          limit: Math.round(limit),
          endsWith: (last.textContent || "").trim().slice(0, 40),
        });
      }
    }
    return report;
  });
  if (overflow.length) {
    throw new Error(
      `the listing overflows its page: ${overflow
        .map((item) => `page ${item.page} by ${item.overBy}px [sheet ${item.sheetHeight}, last ${item.lastTag} bottom ${item.lastBottom} vs limit ${item.limit}]`)
        .join("; ")}`,
    );
  }
}

async function renderPdf(page, html, file) {
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  await page.pdf({ path: file, printBackground: true, preferCSSPageSize: true });
  const size = fs.statSync(file).size;
  if (size < 20000) throw new Error(`${path.basename(file)} is only ${size} bytes — the render produced an empty document`);
  return size;
}

async function main() {
  const runFile = path.join(RUN, "run.json");
  const run = !LISTING_ONLY && fs.existsSync(runFile) ? JSON.parse(fs.readFileSync(runFile, "utf8")) : null;
  if (!LISTING_ONLY && !run) throw new Error(`no run.json in ${RUN} — capture first with tools/store-kit/capture-nomreh.cjs`);

  fs.mkdirSync(OUT, { recursive: true });
  if (!LISTING_ONLY) {
    /* The store images are copied in, so the PDF can point at the same files that get uploaded and the
     * folder stays self-contained when it is handed to someone else. */
    for (const store of ["google", "bazaar", "myket"]) {
      const from = path.join(RUN, "store-out", store);
      if (!fs.existsSync(from)) continue;
      const to = path.join(OUT, "store", store);
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) {
        if (name.endsWith(".png")) fs.copyFileSync(path.join(from, name), path.join(to, name));
      }
    }
  }

  const { instance } = await launch();
  const page = await instance.newPage();

  /*
   * The template's images and fonts are inlined as data URIs. `page.setContent` has no base URL, so a
   * relative `src` resolves against nothing and the frame arrives empty — which is exactly what the
   * first render produced: twelve cards of text with no pictures above them. Inlining also makes the
   * PDF independent of where the folder sits when it is opened.
   */
  const listingHtml = inlineAssets(fs.readFileSync(TEMPLATE, "utf8"));
  const missing = [...listingHtml.matchAll(/src="(?!data:)([^"]+)"/g)].map((match) => match[1]);
  if (missing.length) throw new Error(`the listing still points at files: ${missing.join(", ")}`);
  /* `--dump-html` writes the exact document that was printed, with its images inlined. Two uses: it
   * is how the layout can be looked at in a browser without regenerating the PDF, and it is the file
   * to open if a reviewer asks what page 2 actually says. */
  const dump = flag("dump-html", "");
  if (dump) {
    fs.writeFileSync(path.resolve(dump), listingHtml);
    console.log(`wrote ${dump}`);
  }
  /* The listing is measured at the width of an A4 sheet, the same width the PDF will use. */
  const listingPage = await instance.newPage({ viewport: { width: 794, height: 1123 } });
  await listingPage.setContent(listingHtml, { waitUntil: "load" });
  await listingPage.evaluate(() => document.fonts.ready);
  await assertPagesFit(listingPage);
  const listing = await renderPdf(listingPage, listingHtml, path.join(OUT, "nomreh-store-listing.pdf"));

  if (LISTING_ONLY) {
    await instance.close();
    console.log(`store-assets/nomreh/nomreh-store-listing.pdf   ${Math.round(listing / 1024)} KB`);
    return;
  }

  /* `page.pdf()` defaults to Letter and to a viewport-derived layout. The @page rule in the sheet's
     HTML asks for A4 landscape, but `preferCSSPageSize` only honours it when the page is also laid
     out at that size — the first attempt came out 612×792 (Letter, portrait) with the six cards
     squeezed into the top third. Both are passed explicitly now. */
  const sheetPage = await instance.newPage({ viewport: SHEET });
  const sheetHtml = presentationHtml(run);
  if (flag("dump-sheet", "")) fs.writeFileSync(path.resolve(flag("dump-sheet")), sheetHtml);
  await sheetPage.setContent(sheetHtml, { waitUntil: "load" });
  await sheetPage.evaluate(() => document.fonts.ready);
  const sheetFile = path.join(OUT, "nomreh-presentation.pdf");
  await sheetPage.pdf({
    path: sheetFile,
    width: `${SHEET.width}px`,
    height: `${SHEET.height}px`,
    printBackground: true,
    pageRanges: "1",
  });
  const presentation = fs.statSync(sheetFile).size;
  if (presentation < 20000) throw new Error("the presentation sheet rendered empty");

  await instance.close();

  console.log(`store-assets/nomreh/nomreh-store-listing.pdf   ${Math.round(listing / 1024)} KB`);
  console.log(`store-assets/nomreh/nomreh-presentation.pdf    ${Math.round(presentation / 1024)} KB`);
  console.log(`store images: ${["google", "bazaar", "myket"].map((s) => `${s}=${fs.existsSync(path.join(OUT, "store", s)) ? fs.readdirSync(path.join(OUT, "store", s)).filter((n) => n.endsWith(".png")).length : 0}`).join(" ")}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
