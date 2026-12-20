#!/usr/bin/env node
/**
 * Create the Persian Nomreh platform proposal as a polished PDF and an editable PowerPoint.
 *
 * All product imagery is embedded, unaltered, from `presentation/screenshots/`. The presentation
 * frame and captions are design elements; none is presented as a product screen. Every capture is
 * visibly labelled «دادهٔ نمونه» because the real interface contains demo data.
 *
 * Editable content: slide copy, headings, cards, rules, diagrams and callouts are native PowerPoint
 * elements. Product captures and the approved brand mark remain images.
 *
 * Build (PptxGenJS is a dev-only generator dependency):
 *   npm install --no-save --no-package-lock --ignore-scripts pptxgenjs@4.0.1
 *   node presentation/build-platform-proposal.cjs
 *
 * Set NOMREH_PROPOSAL_PREVIEW_DIR to write temporary high-resolution PNG previews of each page.
 */
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");
const { PDFDocument } = require("pdf-lib");
const PptxGenJS = require("pptxgenjs");

const HERE = __dirname;
const ROOT = path.join(HERE, "..");
const OUTPUT_PDF = path.join(HERE, "nomreh-platform-proposal-fa.pdf");
const OUTPUT_PPTX = path.join(HERE, "nomreh-platform-proposal-fa.pptx");
const PREVIEW_DIR = process.env.NOMREH_PROPOSAL_PREVIEW_DIR || "";
const W = 1920;
const H = 1080;
const PAGE_W_PT = 960;
const PAGE_H_PT = 540;
const PX_PER_IN = W / (PAGE_W_PT / 72);

const C = {
  paper: "#F5F7F4",
  white: "#FFFFFF",
  ink: "#18332F",
  ink2: "#334B46",
  muted: "#667A74",
  faint: "#8B9993",
  line: "#DCE6E1",
  line2: "#C9D8D0",
  brand: "#147D6F",
  deep: "#0D322D",
  pine: "#123E37",
  mint: "#E4F4ED",
  mint2: "#BCE6D5",
  lime: "#C7ED9C",
  amber: "#E8AD4F",
  amberBg: "#FFF5E3",
  blue: "#477E9D",
  blueBg: "#EAF2F7",
  red: "#A65245",
};

const SHOT_FILES = {
  dashboard: "01-dashboard.png",
  questions: "09-wizard-questions.png",
  upload: "10b-upload-list.png",
  review: "04-review.png",
  reports: "05-reports.png",
  classes: "07-classes.png",
};
const SHOT_PATHS = Object.fromEntries(
  Object.entries(SHOT_FILES).map(([key, file]) => [key, path.join(HERE, "screenshots", file)]),
);
const BRAND_PATH = path.join(ROOT, "public", "nomreh-mark.svg");
const FONT_DIR = path.join(HERE, "fonts");
const FONT_WEIGHTS = ["Regular", "Medium", "SemiBold", "Bold", "ExtraBold", "Black"];
const FONT_FACES = Object.fromEntries(FONT_WEIGHTS.map((weight) => [weight, `Vazir${weight}`]));
for (const weight of FONT_WEIGHTS) {
  const fontPath = path.join(FONT_DIR, `Vazirmatn-${weight}.ttf`);
  if (!fs.existsSync(fontPath)) throw new Error(`missing Vazirmatn font: ${fontPath}`);
  GlobalFonts.registerFromPath(fontPath, FONT_FACES[weight]);
}
for (const [name, file] of Object.entries({ ...SHOT_PATHS, brand: BRAND_PATH })) {
  if (!fs.existsSync(file)) throw new Error(`missing ${name} image: ${file}`);
}

const images = {};
let brandImage;

function roundedPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function rect(ctx, x, y, w, h, fill, radius = 0, stroke = null, strokeWidth = 1) {
  ctx.save();
  if (radius) roundedPath(ctx, x, y, w, h, radius);
  else {
    ctx.beginPath();
    ctx.rect(x, y, w, h);
  }
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = strokeWidth;
    ctx.stroke();
  }
  ctx.restore();
}

function rule(ctx, x1, y1, x2, y2, color = C.line, width = 2, dash = []) {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(dash);
  ctx.stroke();
  ctx.restore();
}

function drawText(ctx, value, x, y, options = {}) {
  const {
    size = 28,
    weight = "Regular",
    color = C.ink,
    align = "right",
    direction = "rtl",
    baseline = "top",
    maxWidth,
  } = options;
  ctx.save();
  ctx.direction = direction;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.font = `${size}px ${FONT_FACES[weight] || FONT_FACES.Regular}`;
  ctx.fillStyle = color;
  ctx.fillText(String(value), x, y, maxWidth);
  ctx.restore();
}

function textWidth(ctx, value, size, weight = "Regular") {
  ctx.save();
  ctx.font = `${size}px ${FONT_FACES[weight] || FONT_FACES.Regular}`;
  const width = ctx.measureText(String(value)).width;
  ctx.restore();
  return width;
}

function wrapLines(ctx, text, width, size, weight = "Regular") {
  const all = [];
  for (const paragraph of String(text).split("\n")) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (!words.length) {
      all.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (textWidth(ctx, candidate, size, weight) <= width || !line) line = candidate;
      else {
        all.push(line);
        line = word;
      }
    }
    if (line) all.push(line);
  }
  return all;
}

function paragraph(ctx, text, x, y, width, options = {}) {
  const {
    size = 25,
    weight = "Regular",
    color = C.ink2,
    lineHeight = 1.62,
    align = "right",
    maxLines = Infinity,
  } = options;
  const lines = wrapLines(ctx, text, width, size, weight).slice(0, maxLines);
  lines.forEach((line, index) => drawText(ctx, line, x, y + index * size * lineHeight, {
    size,
    weight,
    color,
    align,
  }));
  return lines.length * size * lineHeight;
}

function pill(ctx, label, x, y, options = {}) {
  const {
    size = 18,
    weight = "Bold",
    color = C.brand,
    background = C.mint,
    padX = 16,
    padY = 10,
    align = "right",
    stroke = null,
  } = options;
  const width = textWidth(ctx, label, size, weight) + padX * 2;
  const height = size + padY * 2;
  const left = align === "right" ? x - width : x;
  rect(ctx, left, y, width, height, background, height / 2, stroke, 1);
  drawText(ctx, label, align === "right" ? x - padX : left + width - padX, y + padY, {
    size,
    weight,
    color,
    align: "right",
  });
  return { x: left, y, width, height };
}

function drawBrand(ctx, x, y, scale = 1, dark = false) {
  const size = 54 * scale;
  ctx.drawImage(brandImage, x, y, size, size);
  drawText(ctx, "نمره", x - 14 * scale, y + 7 * scale, {
    size: 31 * scale,
    weight: "Black",
    color: dark ? C.white : C.deep,
  });
}

function containImage(ctx, image, x, y, w, h) {
  const scale = Math.min(w / image.width, h / image.height);
  const drawW = image.width * scale;
  const drawH = image.height * scale;
  const dx = x + (w - drawW) / 2;
  const dy = y + (h - drawH) / 2;
  ctx.drawImage(image, dx, dy, drawW, drawH);
  return { x: dx, y: dy, w: drawW, h: drawH };
}

/** The UI capture itself is unaltered and fully visible; only the frame is designed. */
function drawBrowserShot(ctx, imageKey, x, y, w, h, title) {
  const image = images[imageKey];
  const barH = 54;
  ctx.save();
  ctx.shadowColor = "rgba(13,50,45,0.12)";
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 13;
  roundedPath(ctx, x, y, w, h, 19);
  ctx.fillStyle = C.white;
  ctx.fill();
  ctx.restore();
  rect(ctx, x + 1, y + 1, w - 2, barH, "#FBFCFB", 18);
  rect(ctx, x + 1, y + barH - 18, w - 2, 19, "#FBFCFB");
  rule(ctx, x + 2, y + barH, x + w - 2, y + barH, "#E4EBE7", 2);
  [0, 1, 2].forEach((index) => {
    ctx.beginPath();
    ctx.arc(x + 25 + index * 18, y + 27, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = ["#E9B7AC", "#F0D28D", "#9CCEB2"][index];
    ctx.fill();
  });
  drawText(ctx, title, x + w / 2, y + 16, {
    size: w < 530 ? 15 : 18,
    weight: "Medium",
    color: C.muted,
    align: "center",
  });
  pill(ctx, "دادهٔ نمونه", x + w - 15, y + 10, {
    size: w < 530 ? 14 : 16,
    padX: 12,
    padY: 6,
  });
  const inset = 10;
  containImage(ctx, image, x + inset, y + barH + 7, w - inset * 2, h - barH - 14);
  roundedPath(ctx, x, y, w, h, 19);
  ctx.strokeStyle = "#DCE6E1";
  ctx.lineWidth = 2;
  ctx.stroke();
}

function pageFooter(ctx, number, dark = false) {
  const color = dark ? "#A8C0B5" : C.faint;
  drawText(ctx, "پلتفرم نمره  ·  پیشنهاد فنی و پایلوت  ·  پیش‌نویس", W - 100, H - 53, {
    size: 16,
    weight: "Medium",
    color,
  });
  drawText(ctx, `${String(number).padStart(2, "0")}   /   09`, 100, H - 53, {
    size: 16,
    weight: "Bold",
    color: dark ? C.lime : C.brand,
    align: "left",
    direction: "ltr",
  });
  rect(ctx, 0, H - 8, W, 8, dark ? C.brand : C.mint2);
}

function slideHeader(ctx, kicker, title, lead, number, options = {}) {
  const { dark = false } = options;
  drawText(ctx, kicker, W - 315, 72, { size: 20, weight: "Bold", color: C.brand });
  drawBrand(ctx, W - 165, 56, 0.72, dark);
  drawText(ctx, title, W - 100, 138, { size: 53, weight: "Black", color: C.deep });
  paragraph(ctx, lead, W - 100, 214, 1430, { size: 24, color: C.muted, lineHeight: 1.48, maxLines: 2 });
  drawText(ctx, String(number).padStart(2, "0"), 100, 72, {
    size: 54,
    weight: "Black",
    color: "#E4ECE7",
    align: "left",
    direction: "ltr",
  });
}

function baseCanvas() {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = C.paper;
  ctx.fillRect(0, 0, W, H);
  return { canvas, ctx };
}

function drawSlide1() {
  const { canvas, ctx } = baseCanvas();
  ctx.fillStyle = C.deep;
  ctx.fillRect(0, 0, W, H);
  for (let x = 70; x < 920; x += 50) rule(ctx, x, 170, x, 960, "rgba(224,245,232,0.045)", 1);
  for (let y = 170; y < 1000; y += 50) rule(ctx, 70, y, 920, y, "rgba(224,245,232,0.045)", 1);
  ctx.save();
  ctx.strokeStyle = "rgba(199,237,156,0.10)";
  ctx.lineWidth = 2;
  for (const [x, y, r] of [[285, 820, 610], [285, 820, 480], [285, 820, 360]]) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();
  rect(ctx, 0, H - 8, W, 8, C.brand);
  drawBrand(ctx, W - 174, 58, 1.04, true);
  pill(ctx, "پیشنهاد فنی‌ـ‌اجرایی", 92, 72, {
    size: 18, color: C.lime, background: "#17473F", stroke: "#36635A", padX: 17, padY: 9, align: "left",
  });
  drawText(ctx, "آزمون، برگه، بازبینی و گزارش", W - 100, 253, {
    size: 25, weight: "Bold", color: C.lime,
  });
  drawText(ctx, "پلتفرم", W - 100, 315, { size: 96, weight: "Black", color: C.white });
  drawText(ctx, "نمره", W - 100, 418, { size: 102, weight: "Black", color: C.lime });
  paragraph(ctx, "مدیریت آزمون و بازبینی نمره با کمک هوش مصنوعی؛ تصمیم نهایی با معلم.", W - 100, 557, 695, {
    size: 32, weight: "Medium", color: "#D7E8E0", lineHeight: 1.68,
  });
  rect(ctx, W - 812, 710, 6, 92, C.brand, 3);
  drawText(ctx, "پیشنهاد اولیه برای بررسی دمو و اجرای پایلوت", W - 140, 712, {
    size: 22, weight: "Bold", color: C.white,
  });
  drawText(ctx, "بدون ادعای دقت یا صرفه‌جوییِ اندازه‌گیری‌نشده", W - 140, 751, {
    size: 18, color: "#B9CCC3",
  });
  rect(ctx, W - 810, 833, 710, 60, "#183F38", 12, "#356258", 1.5);
  drawText(ctx, "مخاطب", W - 140, 851, { size: 16, color: "#A9C2B6" });
  drawText(ctx, "⟦نام مدرسه / مجموعهٔ آموزشی⟧", W - 225, 846, { size: 21, weight: "Bold", color: C.white });
  drawText(ctx, "نسخهٔ پیش‌نویس  ·  زمان‌بندی و هزینه پس از توافق تکمیل می‌شود", W - 100, 931, {
    size: 16, color: "#A9C2B6",
  });
  drawBrowserShot(ctx, "dashboard", 92, 235, 835, 590, "داشبورد معلم — رابط واقعی اپ");
  pill(ctx, "رابط واقعی اپ  ·  دادهٔ نمونه", 904, 849, {
    size: 16, color: "#E5F2EB", background: "#17473F", stroke: "#36635A", padX: 17, padY: 9,
  });
  pageFooter(ctx, 1, true);
  return canvas;
}

function drawSlide2() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "خلاصهٔ پیشنهاد", "از آزمون تا گزارش، در یک جریان فارسی", "برای مدرسه‌ها و مجموعه‌های آموزشی که می‌خواهند آماده‌سازی آزمون، ورود برگه، بازبینی و گزارش را در یک فضای کاری دنبال کنند.", 2);
  drawBrowserShot(ctx, "dashboard", 92, 316, 915, 560, "نمای داشبورد معلم");
  rect(ctx, 1058, 314, 770, 180, C.deep, 21);
  rect(ctx, 1058, 314, 8, 180, C.lime, 4);
  drawText(ctx, "اصل طراحی", 1775, 342, { size: 19, weight: "Bold", color: C.lime });
  drawText(ctx, "پیشنهاد مدل، نمرهٔ نهایی نیست.", 1775, 385, { size: 36, weight: "Black", color: C.white });
  drawText(ctx, "معلم پیش‌نویس را می‌بیند، اصلاح می‌کند و تأیید می‌کند.", 1775, 440, { size: 22, color: "#C7DAD1" });

  const values = [
    ["جریان منسجم", "آزمون و بارم ← برگه ← بازبینی ← گزارش"],
    ["کنترل انسانی", "شاهد و هشدار کنار پیشنهاد؛ اصلاح دستی محفوظ"],
    ["ارزیابی محدود", "شروع با دمو؛ پایلوت با دامنه و معیار توافق‌شده"],
  ];
  values.forEach(([title, body], index) => {
    const y = 525 + index * 99;
    rect(ctx, 1058, y, 770, 82, C.white, 14, C.line, 1.5);
    rect(ctx, 1761, y + 23, 36, 36, C.mint, 11);
    drawText(ctx, String(index + 1), 1779, y + 30, { size: 19, weight: "Black", color: C.brand, align: "center", direction: "ltr" });
    drawText(ctx, title, 1715, y + 16, { size: 22, weight: "Black", color: C.deep });
    drawText(ctx, body, 1715, y + 49, { size: 17, color: C.muted });
  });
  drawText(ctx, "قاب: اسکرین‌شات واقعی از رابط برنامه  ·  عددها و نام‌ها: دادهٔ نمونه", 1000, 906, {
    size: 17, color: C.muted,
  });
  pageFooter(ctx, 2);
  return canvas;
}

function drawSlide3() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "مسیر کار", "یک مسیر، چهار ایستگاه", "هر قاب در این مسیر، تصویر واقعی از همان صفحه در اپ است؛ قاب‌بندی و عنوان‌ها عناصر طراحی ارائه‌اند.", 3);
  const steps = [
    { key: "questions", title: "۱  آزمون و بارم", body: "تعریف سؤال، کلید و معیار نمره." },
    { key: "upload", title: "۲  ورود برگه", body: "عکس یا PDF و مشخص‌کردن برگهٔ هر دانش‌آموز." },
    { key: "review", title: "۳  بازبینی", body: "مقایسهٔ پیشنهاد با برگهٔ اصلی و ثبت اصلاح." },
    { key: "reports", title: "۴  گزارش", body: "مشاهدهٔ نتیجهٔ کلاس پس از تأییدها." },
  ];
  const cardW = 416;
  const cardH = 515;
  const gap = 22;
  steps.forEach((step, index) => {
    const x = W - 92 - cardW - index * (cardW + gap);
    const y = 342;
    rect(ctx, x, y, cardW, cardH, C.white, 18, C.line, 1.5);
    drawBrowserShot(ctx, step.key, x + 17, y + 18, cardW - 34, 273, ["تعریف سؤال و بارم", "فهرست برگه‌ها", "بازبینی معلم", "گزارش کلاس"][index]);
    rect(ctx, x + cardW - 73, y + 317, 40, 40, C.mint, 12);
    drawText(ctx, String(index + 1), x + cardW - 53, y + 324, { size: 20, weight: "Black", color: C.brand, align: "center", direction: "ltr" });
    drawText(ctx, step.title, x + cardW - 90, y + 319, { size: 25, weight: "Black", color: C.deep });
    paragraph(ctx, step.body, x + cardW - 29, y + 379, cardW - 58, { size: 20, color: C.muted, lineHeight: 1.58, maxLines: 3 });
  });
  rect(ctx, 95, 894, 1730, 58, "#EAF3EE", 12);
  drawText(ctx, "✓", 1787, 908, { size: 22, weight: "Black", color: C.brand });
  drawText(ctx, "قاب‌ها از اپ واقعی‌اند و تصویر محصولِ ساختگی نیستند؛ دادهٔ داخل آن‌ها صرفاً نمایشی است.", 1755, 908, {
    size: 19, weight: "Medium", color: C.ink2,
  });
  pageFooter(ctx, 3);
  return canvas;
}

function drawSlide4() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "کنترل انسانی", "تصمیم آموزشی نزد معلم می‌ماند", "بازبینی، برگهٔ اصلی را کنار پاسخ و نمرهٔ پیشنهادی نگه می‌دارد تا خروجی خودکار به نمرهٔ قطعی تبدیل نشود.", 4);
  drawBrowserShot(ctx, "review", 92, 326, 930, 565, "بازبینی سؤال‌به‌سؤال");
  rect(ctx, 1065, 314, 763, 592, C.deep, 22);
  pill(ctx, "قاعدهٔ محصول", 1767, 345, { size: 17, color: C.lime, background: "#19493F", padX: 15, padY: 8 });
  paragraph(ctx, "هیچ پیشنهاد هوش مصنوعی\nبه‌تنهایی نمرهٔ نهایی نیست.", 1768, 402, 630, {
    size: 39, weight: "Black", color: C.white, lineHeight: 1.4,
  });
  const points = [
    "پاسخ و نمرهٔ پیشنهادی، سؤال‌به‌سؤال",
    "پیوند به همان بخش از برگهٔ اصلی",
    "هشدار برای ابهام و امکان اصلاح انسانی",
    "ثبت تأیید یا تغییر توسط معلم",
  ];
  points.forEach((item, index) => {
    const y = 565 + index * 57;
    rect(ctx, 1737, y + 3, 30, 30, "#23574C", 9);
    drawText(ctx, String(index + 1).padStart(2, "0"), 1752, y + 8, { size: 13, weight: "Black", color: C.lime, align: "center", direction: "ltr" });
    drawText(ctx, item, 1694, y + 3, { size: 19, weight: "Medium", color: "#E4EFE9" });
  });
  paragraph(ctx, "«اعتماد مدل» را تضمین صحت یا احتمال کالیبره‌شده نخوانید؛ کیفیت باید در پایلوت مستقل سنجیده شود.", 1768, 811, 640, {
    size: 16, color: "#D7C49D", lineHeight: 1.56,
  });
  pageFooter(ctx, 4);
  return canvas;
}

function drawSlide5() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "صفحه‌های محصول", "نمایی از رابط واقعی پلتفرم", "سه صفحه از محیط فعلی برنامه؛ قاب‌ها همه با دادهٔ نمونه برچسب خورده‌اند و هیچ عددی نتیجهٔ یک مدرسه نیست.", 5);
  const cards = [
    { key: "classes", title: "کلاس‌ها و دانش‌آموزان", sub: "ساختار کلاس و فهرست اعضا" },
    { key: "dashboard", title: "داشبورد معلم", sub: "وضعیت آزمون و موارد نیازمند بازبینی" },
    { key: "reports", title: "گزارش کلاس", sub: "توزیع و تحلیل سؤال‌به‌سؤال" },
  ];
  const cardW = 544;
  const gap = 26;
  cards.forEach((item, index) => {
    const x = W - 92 - cardW - index * (cardW + gap);
    const y = 330;
    rect(ctx, x, y, cardW, 467, C.white, 18, C.line, 1.5);
    drawBrowserShot(ctx, item.key, x + 15, y + 15, cardW - 30, 342, item.title);
    drawText(ctx, item.title, x + cardW - 25, y + 376, { size: 23, weight: "Black", color: C.deep });
    drawText(ctx, item.sub, x + cardW - 25, y + 418, { size: 17, color: C.muted });
  });
  rect(ctx, 92, 842, 1736, 86, C.deep, 15);
  drawText(ctx, "جریان‌های قابل مشاهده", 1784, 865, { size: 19, weight: "Black", color: C.lime });
  const modules = ["آزمون و بارم", "ورود عکس و PDF", "بازبینی", "گزارش و کارنامه"];
  modules.forEach((item, index) => {
    const x = 1330 - index * 302;
    ctx.beginPath(); ctx.arc(x + 7, 884, 6, 0, Math.PI * 2); ctx.fillStyle = C.lime; ctx.fill();
    drawText(ctx, item, x - 12, 870, { size: 18, weight: "Medium", color: C.white });
  });
  drawText(ctx, "نام‌ها، آمارها و نمره‌های دیده‌شده در قاب‌ها نمایشی‌اند؛ این تصاویر عملکرد مشتری یا ارزیابی مدل نیستند.", 1785, 950, {
    size: 16, color: C.muted,
  });
  pageFooter(ctx, 5);
  return canvas;
}

function drawSlide6() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "استقرار و داده", "دو شیوهٔ اجرا؛ یک نکتهٔ مهم دربارهٔ هوش مصنوعی", "ذخیره‌سازی محلی را با پردازش کاملاً محلی اشتباه نگیریم: درخواست AI به اینترنت و Provider پیکربندی‌شده نیاز دارد.", 6);
  const deployCards = [
    {
      x: 975,
      accent: C.blue,
      label: "APK مستقل Android",
      title: "روی یک گوشی",
      body: "دادهٔ کاری در فضای خصوصی همان دستگاه است؛ همگام‌سازی و backup ابری میان گوشی‌ها وجود ندارد. حذف برنامه، دادهٔ محلی را پاک می‌کند.",
      foot: "یک دستگاه  ·  انتقال داده باید جداگانه برنامه‌ریزی شود",
    },
    {
      x: 92,
      accent: C.brand,
      label: "وب / چندکاربره",
      title: "روی سرور محل استقرار",
      body: "معلم‌ها از مرورگر به همان deployment وصل می‌شوند. فایل‌ها و پایگاه‌داده روی سرور می‌مانند؛ دسترسی، پشتیبان‌گیری و حذف به پیکربندی استقرار وابسته است.",
      foot: "چندکاربره  ·  HTTPS، backup و عملیات سرور باید تأیید شوند",
    },
  ];
  deployCards.forEach((card) => {
    rect(ctx, card.x, 323, 852, 245, C.white, 18, C.line, 1.5);
    rect(ctx, card.x, 323, 852, 8, card.accent, 4);
    pill(ctx, card.label, card.x + 823, 345, { size: 16, color: card.accent, background: card.accent === C.blue ? C.blueBg : C.mint, padX: 14, padY: 7 });
    drawText(ctx, card.title, card.x + 823, 393, { size: 28, weight: "Black", color: C.deep });
    paragraph(ctx, card.body, card.x + 823, 438, 780, { size: 17, color: C.muted, lineHeight: 1.55, maxLines: 3 });
    drawText(ctx, card.foot, card.x + 823, 528, { size: 15, weight: "Bold", color: card.accent });
  });

  rect(ctx, 92, 601, 1736, 177, C.deep, 16);
  drawText(ctx, "مسیر درخواست هوش مصنوعی", 1784, 620, { size: 19, weight: "Black", color: C.lime });
  const nodes = [
    { x: 1414, w: 330, title: "برگه و دادهٔ لازم", sub: "تصویر / PDF / اطلاعات آزمون", fill: "#214A42", color: C.white },
    { x: 1005, w: 330, title: "Runtime نمره", sub: "در وب یا روی همان گوشی", fill: "#E4F4ED", color: C.deep },
    { x: 596, w: 330, title: "Provider پیکربندی‌شده", sub: "نام/مدل/قرارداد: ⟦تکمیل شود⟧", fill: "#214A42", color: C.white },
    { x: 187, w: 330, title: "پیشنهاد برای بازبینی", sub: "تأیید یا اصلاح با معلم", fill: "#214A42", color: C.white },
  ];
  nodes.forEach((node) => {
    rect(ctx, node.x, 669, node.w, 83, node.fill, 12, node.fill === "#E4F4ED" ? null : "#42655C", 1);
    drawText(ctx, node.title, node.x + node.w / 2, 682, { size: 18, weight: "Black", color: node.color, align: "center" });
    drawText(ctx, node.sub, node.x + node.w / 2, 714, { size: 13, color: node.fill === "#E4F4ED" ? C.muted : "#C2D5CC", align: "center" });
  });
  [1378, 969, 560].forEach((x) => drawText(ctx, "←", x, 694, { size: 28, weight: "Bold", color: C.lime, align: "center" }));
  rect(ctx, 92, 809, 1736, 101, C.amberBg, 13);
  rect(ctx, 1818, 809, 7, 101, C.amber, 4);
  drawText(ctx, "پیش از دادهٔ واقعی", 1780, 826, { size: 17, weight: "Black", color: "#76551D" });
  paragraph(ctx, "محتوای لازم از برگه و اطلاعات آزمون به Provider ارسال می‌شود؛ منطقهٔ پردازش، ماندگاری، استفادهٔ ثانویه و روش حذف باید از تنظیمات و قرارداد همان سرویس تأیید شوند.", 1744, 854, 1585, {
    size: 16, color: "#745F3A", lineHeight: 1.5, maxLines: 2,
  });
  pageFooter(ctx, 6);
  return canvas;
}

function drawSlide7() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "طرح ارزیابی", "پایلوت کوچک، با معیارهای پیش از شروع", "این پیشنهاد، آزمون کنترل‌شده است؛ نه ادعای صرفه‌جویی، دقت یا آمادگی تولید. دامنه و مدت را مدرسه و مالک محصول تعیین می‌کنند.", 7);
  const steps = [
    { title: "دامنه و مجوز", tag: "پیش از شروع", body: "مدرسه، درس، کاربران، نسخه، دادهٔ مجاز و مالک تصمیم را مکتوب کنید." },
    { title: "دموی داده‌نمونه", tag: "آزمون مسیر", body: "مسیر کامل را از تعریف آزمون تا گزارش، بدون دادهٔ دانش‌آموز تمرین کنید." },
    { title: "اجرای محدود", tag: "پایلوت", body: "نمرهٔ مرجع را مستقل ثبت کنید؛ همهٔ پیشنهادها با معلم بازبینی شوند." },
    { title: "گزارش و تصمیم", tag: "پس از اجرا", body: "اصلاح‌ها، زمان، هزینه و موارد ناقص را با تعریف روشن اندازه بگیرید." },
  ];
  const cardW = 416;
  const gap = 22;
  steps.forEach((step, index) => {
    const x = W - 92 - cardW - index * (cardW + gap);
    rect(ctx, x, 342, cardW, 355, C.white, 17, C.line, 1.5);
    drawText(ctx, String(index + 1).padStart(2, "0"), x + cardW - 25, 366, { size: 47, weight: "Black", color: "#D6E5DC", direction: "ltr" });
    pill(ctx, step.tag, x + cardW - 24, 444, { size: 15, padX: 12, padY: 6 });
    drawText(ctx, step.title, x + cardW - 24, 490, { size: 26, weight: "Black", color: C.deep });
    paragraph(ctx, step.body, x + cardW - 24, 542, cardW - 48, { size: 18, color: C.muted, lineHeight: 1.65, maxLines: 4 });
  });
  rect(ctx, 92, 738, 851, 135, "#EAF3EE", 15);
  drawText(ctx, "چه چیزی را می‌سنجیم؟", 909, 760, { size: 20, weight: "Black", color: C.deep });
  paragraph(ctx, "موارد قابل‌پردازش، نوع و تعداد اصلاح‌ها، زمان کار، هزینهٔ Provider و خطاهای فنی — با مخرج و دامنهٔ مشخص.", 909, 803, 770, {
    size: 17, color: C.muted, lineHeight: 1.55, maxLines: 2,
  });
  rect(ctx, 977, 738, 851, 135, C.amberBg, 15);
  drawText(ctx, "چه چیزی را پیشاپیش وعده نمی‌دهیم؟", 1790, 760, { size: 20, weight: "Black", color: "#74591F" });
  paragraph(ctx, "درصد دقت، کاهش زمان، نرخ خطای تعمیم‌پذیر یا نتیجهٔ یک مدرسه برای همهٔ درس‌ها.", 1790, 803, 770, {
    size: 17, color: "#755F36", lineHeight: 1.55, maxLines: 2,
  });
  rect(ctx, 92, 895, 1736, 48, C.deep, 11);
  drawText(ctx, "خروجی مورد انتظار: گزارش محدود به دامنهٔ پایلوت + تصمیم ادامه / اصلاح / توقف", 1785, 908, {
    size: 18, weight: "Bold", color: C.white,
  });
  pageFooter(ctx, 7);
  return canvas;
}

function drawSlide8() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "گام بعد", "پیش از زمان‌بندی و هزینه، این موارد را نهایی کنیم", "این فایل پیش‌نویس است؛ تا زمان تکمیل موارد زیر، دمو، پایلوت، پشتیبانی یا سیاست داده قطعی تلقی نمی‌شوند.", 8);
  const decisions = [
    ["01", "مخاطب و دامنه", "⟦مدرسه، درس، کاربران و بازهٔ زمانی⟧"],
    ["02", "نسخه و استقرار", "⟦وب/چندکاربره یا APK مستقل Android⟧"],
    ["03", "Provider و داده", "⟦مدل، منطقه، ماندگاری و قرارداد تأیید شود⟧"],
    ["04", "مالک و پشتیبانی", "⟦مسئول استقرار و راه تماس رسمی⟧"],
  ];
  decisions.forEach(([number, title, description], index) => {
    const x = index % 2 === 0 ? 529 : 92;
    const y = index < 2 ? 340 : 475;
    rect(ctx, x, y, 407, 112, C.white, 14, C.line, 1.5);
    rect(ctx, x + 340, y + 18, 43, 43, C.mint, 12);
    drawText(ctx, number, x + 361, y + 28, { size: 14, weight: "Black", color: C.brand, align: "center", direction: "ltr" });
    drawText(ctx, title, x + 317, y + 18, { size: 20, weight: "Black", color: C.deep });
    paragraph(ctx, description, x + 317, y + 58, 308, { size: 15, color: C.muted, lineHeight: 1.45, maxLines: 2 });
  });
  rect(ctx, 977, 326, 851, 422, C.deep, 20);
  ctx.save();
  ctx.strokeStyle = "rgba(199,237,156,0.18)";
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(1736, 690, 250, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(1736, 690, 185, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
  drawBrand(ctx, 1718, 356, 0.78, true);
  drawText(ctx, "از یک دمو با دادهٔ نمونه", 1782, 454, { size: 29, weight: "Black", color: C.lime });
  drawText(ctx, "شروع کنیم.", 1782, 498, { size: 47, weight: "Black", color: C.white });
  paragraph(ctx, "پس از تأیید دامنه و سیاست داده، دمو یا پایلوت را با معیارهای ازپیش‌توافق‌شده برنامه‌ریزی کنید.", 1782, 567, 695, {
    size: 18, color: "#D0E1D9", lineHeight: 1.58, maxLines: 3,
  });
  rule(ctx, 1080, 676, 1780, 676, "#396157", 2);
  drawText(ctx, "راه تماس / لینک دمو", 1782, 693, { size: 15, color: "#A9C2B7" });
  drawText(ctx, "⟦پس از تأیید مالک محصول درج شود⟧", 1782, 721, { size: 17, weight: "Bold", color: C.white });
  rect(ctx, 92, 637, 844, 111, "#EAF3EE", 13);
  drawText(ctx, "پیش‌نیاز انتشار پیشنهاد", 904, 656, { size: 17, weight: "Black", color: C.brand });
  paragraph(ctx, "نام مخاطب، هزینه، زمان‌بندی، لینک دمو، پشتیبانی و سیاست داده هنوز تأیید نشده‌اند. این فایل ادعای ثبت یا انتشار در Google Play / بازار ندارد.", 904, 691, 780, {
    size: 15, color: C.muted, lineHeight: 1.45, maxLines: 3,
  });
  pageFooter(ctx, 8);
  return canvas;
}

function drawSlide9() {
  const { canvas, ctx } = baseCanvas();
  slideHeader(ctx, "پیوست فنی · پژوهشی", "زمان آموزش OCR؛ جدا از قابلیت محصول", "مدل CRNN فارسیِ ترکیبی در مسیر فعلی تصحیح نمره فعال نیست. این زمان‌بندی برآورد اجراست، نه وعدهٔ عرضه یا نتیجهٔ دقت.", 9);

  // Calculation panel.
  rect(ctx, 92, 322, 1067, 585, C.white, 19, C.line, 1.5);
  pill(ctx, "برآورد از progress واقعی", 1118, 346, { size: 16, color: C.brand, background: C.mint, padX: 14, padY: 7 });
  drawText(ctx, "نقطهٔ اندازه‌گیری گزارش‌شده", 1118, 395, { size: 21, weight: "Black", color: C.deep });
  drawText(ctx, "آخرین بررسی API: run هنوز in_progress بود؛ شمار batch زنده تأیید نشد.", 1118, 425, { size: 14, color: C.muted });
  rect(ctx, 126, 453, 994, 102, "#F2F7F3", 12);
  drawText(ctx, "Epoch 1 / 20", 1081, 470, { size: 20, weight: "Black", color: C.deep });
  drawText(ctx, "Batch 1,300 / 2,016", 1081, 507, { size: 18, weight: "Medium", color: C.ink2 });
  drawText(ctx, "elapsed_s = 2,498", 161, 488, { size: 19, weight: "Bold", color: C.brand, direction: "ltr", align: "left" });

  const calculations = [
    ["نرخ مشاهده‌شده", "2,498 s ÷ 1,300 batches = 1.9215 s / batch"],
    ["مدت یک epoch", "2,016 batches × 1.9215 s = 3,874 s ≈ 64.6 min"],
    ["آموزش خام ۲۰ epoch", "20 × 2,016 × 1.9215 s = 77,476 s ≈ 21 h 31 min"],
  ];
  calculations.forEach(([title, value], index) => {
    const y = 594 + index * 79;
    drawText(ctx, title, 1080, y, { size: 18, weight: "Bold", color: C.muted });
    drawText(ctx, value, 160, y + 31, { size: index === 2 ? 16 : 17, weight: "Black", color: index === 2 ? C.brand : C.deep, align: "left", direction: "ltr" });
    if (index < calculations.length - 1) rule(ctx, 140, y + 66, 1115, y + 66, C.line, 1.5);
  });
  rect(ctx, 126, 843, 994, 42, C.mint, 9);
  drawText(ctx, "برآورد تقریبی تا snapshot 0082", 1092, 853, { size: 14, weight: "Bold", color: C.brand });
  drawText(ctx, "epoch 2: ≈570 / 2,016 batches  |  ≈28%  |  ≈20h 08m raw remaining", 160, 853, {
    size: 13, weight: "Bold", color: C.brand, align: "left", direction: "ltr",
  });

  // Guardrails panel.
  rect(ctx, 1189, 322, 639, 585, C.deep, 19);
  pill(ctx, "محدودیت‌ها و ادامهٔ کار", 1785, 346, { size: 16, color: C.lime, background: "#1B4A40", padX: 14, padY: 7 });
  drawText(ctx, "این run کامل نمی‌شود در یک گام.", 1785, 402, { size: 24, weight: "Black", color: C.white });
  const cautions = [
    ["۳۰۰ دقیقه", "حدّ زمانی گام train؛ job سقف ۳۶۰ دقیقه دارد."],
    ["ادامه دستی", "checkpoint برای resume طراحی شده؛ workflow به‌طور خودکار run تازه را شروع نمی‌کند. پس از پایان/timeout، resume_run_id لازم است."],
    ["نه ارزیابی مستقل", "تمام ردیف‌های هر دو منبع در آموزش‌اند؛ holdout و سنجهٔ CER/WER مستقل نداریم."],
    ["نه قابلیت محصول", "این CRNN در مسیر grading فعال نیست؛ دقت یا زمان عرضه ادعا نمی‌شود."],
  ];
  cautions.forEach(([label, body], index) => {
    const y = 466 + index * 96;
    rect(ctx, 1740, y + 2, 30, 30, "#24574C", 9);
    drawText(ctx, String(index + 1).padStart(2, "0"), 1755, y + 8, { size: 13, weight: "Black", color: C.lime, align: "center", direction: "ltr" });
    drawText(ctx, label, 1693, y, { size: 17, weight: "Black", color: C.lime });
    paragraph(ctx, body, 1693, y + 31, 500, { size: 14, color: "#D3E2DA", lineHeight: 1.42, maxLines: 3 });
  });
  drawText(ctx, "پیشرفت نزدیک به snapshot از زمان step برآورد شده، نه batch زندهٔ مستقیم؛ لاگ run درحال اجرا در دسترس نبود و دانلود artifact با EOF شکست خورد.", 1780, 929, {
    size: 13, color: C.muted,
  });
  pageFooter(ctx, 9);
  return canvas;
}

const slideDrawers = [drawSlide1, drawSlide2, drawSlide3, drawSlide4, drawSlide5, drawSlide6, drawSlide7, drawSlide8, drawSlide9];

async function writePdf(canvases) {
  const pdf = await PDFDocument.create();
  pdf.setTitle("پلتفرم نمره — پیشنهاد فنی و پایلوت");
  pdf.setSubject("پیشنهاد فارسی برای مدرسه‌ها و مجموعه‌های آموزشی");
  pdf.setAuthor("پلتفرم نمره");
  pdf.setCreator("Nomreh proposal generator");
  for (const canvas of canvases) {
    const pngBytes = canvas.toBuffer("image/png");
    const image = await pdf.embedPng(pngBytes);
    const page = pdf.addPage([PAGE_W_PT, PAGE_H_PT]);
    page.drawImage(image, { x: 0, y: 0, width: PAGE_W_PT, height: PAGE_H_PT });
  }
  fs.writeFileSync(OUTPUT_PDF, await pdf.save({ useObjectStreams: true }));
}

function px(value) {
  return value / PX_PER_IN;
}

function addPptShape(slide, type, x, y, w, h, fill, options = {}) {
  const opts = {
    x: px(x), y: px(y), w: px(w), h: px(h),
    fill: fill ? { color: fill.replace("#", "") } : { color: "FFFFFF", transparency: 100 },
    line: options.line ? { color: options.line.replace("#", ""), width: options.lineWidth || 1 } : { color: fill ? fill.replace("#", "") : "FFFFFF", transparency: 100 },
    radius: options.radius,
  };
  if (options.transparency !== undefined) opts.fill.transparency = options.transparency;
  slide.addShape(type, opts);
}

function addPptText(slide, text, x, y, w, h, options = {}) {
  slide.addText(String(text), {
    x: px(x), y: px(y), w: px(w), h: px(h),
    fontFace: "Vazirmatn",
    fontSize: (options.size || 24) / 2,
    bold: options.bold || false,
    color: (options.color || C.ink).replace("#", ""),
    align: options.align || "right",
    valign: options.valign || "mid",
    margin: 0,
    breakLine: false,
    fit: "shrink",
    rtlMode: options.rtl === false ? false : true,
    lang: "fa-IR",
    paraSpaceAfterPt: 0,
    charSpacing: 0,
  });
}

function addPptBrand(slide, pptx, x, y, scale = 1, dark = false, logoData) {
  const size = 54 * scale;
  slide.addImage({ data: logoData, x: px(x), y: px(y), w: px(size), h: px(size), altText: "نشان برنامهٔ نمره" });
  addPptText(slide, "نمره", x - 14 * scale - 62 * scale, y + 4 * scale, 62 * scale, 46 * scale, {
    size: 30 * scale, bold: true, color: dark ? C.white : C.deep,
  });
}

function addPptPill(slide, pptx, label, rightX, y, options = {}) {
  const width = options.width || Math.max(135, label.length * (options.size || 16) * 0.62 + 34);
  const height = options.height || 40;
  const left = rightX - width;
  addPptShape(slide, pptx.ShapeType.roundRect, left, y, width, height, options.background || C.mint, {
    line: options.stroke || null,
    lineWidth: 0.7,
  });
  addPptText(slide, label, left + 9, y + 3, width - 18, height - 6, {
    size: options.size || 16, bold: true, color: options.color || C.brand, align: "center",
  });
}

function addPptShot(slide, pptx, imageKey, x, y, w, h, title, logoData) {
  const barH = Math.min(54, Math.max(34, h * 0.12));
  addPptShape(slide, pptx.ShapeType.roundRect, x, y, w, h, C.white, { line: C.line, lineWidth: 1 });
  addPptShape(slide, pptx.ShapeType.rect, x + 1, y + 1, w - 2, barH, "#FBFCFB");
  addPptShape(slide, pptx.ShapeType.rect, x + 1, y + barH - 7, w - 2, 8, "#FBFCFB");
  addPptShape(slide, pptx.ShapeType.line, x + 5, y + barH, w - 10, 0, "#FFFFFF", { line: "#E4EBE7", lineWidth: 1 });
  const dotR = Math.min(6, barH / 8);
  ["E9B7AC", "F0D28D", "9CCEB2"].forEach((color, index) => {
    slide.addShape(pptx.ShapeType.ellipse, {
      x: px(x + 21 + index * 17), y: px(y + barH / 2 - dotR), w: px(dotR * 2), h: px(dotR * 2),
      fill: { color }, line: { color, transparency: 100 },
    });
  });
  addPptText(slide, title, x + 95, y + 7, Math.max(120, w - 270), barH - 12, {
    size: w < 500 ? 14 : 16, color: C.muted, align: "center",
  });
  const pillW = w < 500 ? 104 : 125;
  addPptPill(slide, pptx, "دادهٔ نمونه", x + w - 11, y + (barH - 34) / 2, {
    width: pillW, height: 34, size: 14, background: C.mint, color: C.brand,
  });
  const img = images[imageKey];
  const innerX = x + 9;
  const innerY = y + barH + 7;
  const innerW = w - 18;
  const innerH = h - barH - 15;
  const aspect = img.width / img.height;
  let drawW = innerW;
  let drawH = drawW / aspect;
  if (drawH > innerH) {
    drawH = innerH;
    drawW = drawH * aspect;
  }
  const drawX = innerX + (innerW - drawW) / 2;
  const drawY = innerY + (innerH - drawH) / 2;
  slide.addImage({ path: SHOT_PATHS[imageKey], x: px(drawX), y: px(drawY), w: px(drawW), h: px(drawH), altText: `اسکرین‌شات واقعی از ${title} با دادهٔ نمونه` });
  // Overlay a transparent border to retain the rounded card edge without cropping the capture.
  slide.addShape(pptx.ShapeType.roundRect, {
    x: px(x), y: px(y), w: px(w), h: px(h),
    fill: { color: "FFFFFF", transparency: 100 }, line: { color: "DCE6E1", width: 0.8 },
  });
}

function pptBase(pptx, number, kicker, title, lead, logoData) {
  const slide = pptx.addSlide();
  slide.background = { color: C.paper.replace("#", "") };
  addPptShape(slide, pptx.ShapeType.rect, 0, H - 8, W, 8, C.mint2);
  addPptBrand(slide, pptx, W - 165, 56, 0.72, false, logoData);
  addPptText(slide, kicker, 1385, 60, 255, 34, { size: 17, bold: true, color: C.brand });
  addPptText(slide, title, 100, 133, W - 200, 67, { size: 51, bold: true, color: C.deep });
  addPptText(slide, lead, 100, 205, W - 200, 72, { size: 22, color: C.muted, valign: "top" });
  addPptText(slide, String(number).padStart(2, "0"), 96, 60, 62, 44, { size: 27, bold: true, color: "DCE8E1", align: "left", rtl: false });
  addPptText(slide, "پلتفرم نمره  ·  پیشنهاد فنی و پایلوت  ·  پیش‌نویس", W - 640, H - 68, 540, 28, { size: 13, color: C.faint });
  addPptText(slide, `${String(number).padStart(2, "0")}   /   09`, 92, H - 68, 170, 28, { size: 13, bold: true, color: C.brand, align: "left", rtl: false });
  return slide;
}

function makePptx(logoData) {
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "NOMREH_WIDE", width: PAGE_W_PT / 72, height: PAGE_H_PT / 72 });
  pptx.layout = "NOMREH_WIDE";
  pptx.rtlMode = true;
  pptx.author = "پلتفرم نمره";
  pptx.subject = "پیشنهاد فنی و پایلوت برای پلتفرم نمره";
  pptx.title = "پلتفرم نمره — پیشنهاد فنی و پایلوت";
  pptx.company = "پلتفرم نمره";
  pptx.lang = "fa-IR";
  pptx.theme = {
    headFontFace: "Vazirmatn",
    bodyFontFace: "Vazirmatn",
    lang: "fa-IR",
  };
  pptx.layout = "NOMREH_WIDE";

  // 01 — cover. All type and frames are editable; the only large image is the real dashboard capture.
  {
    const slide = pptx.addSlide();
    slide.background = { color: C.deep.replace("#", "") };
    addPptShape(slide, pptx.ShapeType.rect, 0, H - 8, W, 8, C.brand);
    addPptBrand(slide, pptx, W - 174, 58, 1.04, true, logoData);
    addPptPill(slide, pptx, "پیشنهاد فنی‌ـ‌اجرایی", 304, 72, { width: 212, height: 42, size: 16, color: C.lime, background: "17473F", stroke: "36635A" });
    addPptShot(slide, pptx, "dashboard", 92, 235, 835, 590, "داشبورد معلم — رابط واقعی اپ", logoData);
    addPptPill(slide, pptx, "رابط واقعی اپ  ·  دادهٔ نمونه", 904, 849, { width: 278, height: 42, size: 15, color: "E5F2EB", background: "17473F", stroke: "36635A" });
    addPptText(slide, "آزمون، برگه، بازبینی و گزارش", 1040, 247, 770, 43, { size: 23, bold: true, color: C.lime });
    addPptText(slide, "پلتفرم", 1040, 308, 770, 112, { size: 75, bold: true, color: C.white });
    addPptText(slide, "نمره", 1040, 405, 770, 115, { size: 78, bold: true, color: C.lime });
    addPptText(slide, "مدیریت آزمون و بازبینی نمره با کمک هوش مصنوعی؛ تصمیم نهایی با معلم.", 1040, 546, 710, 102, { size: 25, color: "D7E8E0", valign: "top" });
    addPptShape(slide, pptx.ShapeType.rect, 1007, 710, 6, 92, C.brand);
    addPptText(slide, "پیشنهاد اولیه برای بررسی دمو و اجرای پایلوت", 1034, 708, 710, 44, { size: 19, bold: true, color: C.white });
    addPptText(slide, "بدون ادعای دقت یا صرفه‌جوییِ اندازه‌گیری‌نشده", 1034, 750, 710, 40, { size: 16, color: "B9CCC3" });
    addPptShape(slide, pptx.ShapeType.roundRect, 1010, 833, 800, 60, "183F38", { line: "356258", lineWidth: 0.8 });
    addPptText(slide, "مخاطب:  ⟦نام مدرسه / مجموعهٔ آموزشی⟧", 1040, 842, 730, 42, { size: 17, bold: true, color: C.white });
    addPptText(slide, "نسخهٔ پیش‌نویس  ·  زمان‌بندی و هزینه پس از توافق تکمیل می‌شود", 1040, 927, 770, 36, { size: 14, color: "A9C2B6" });
    addPptText(slide, "پلتفرم نمره  ·  پیشنهاد فنی و پایلوت  ·  پیش‌نویس", 1260, H - 68, 550, 28, { size: 13, color: "A8C0B5" });
    addPptText(slide, "01   /   09", 92, H - 68, 170, 28, { size: 13, bold: true, color: C.lime, align: "left", rtl: false });
  }

  // 02 — proposition.
  {
    const slide = pptBase(pptx, 2, "خلاصهٔ پیشنهاد", "از آزمون تا گزارش، در یک جریان فارسی", "برای مدرسه‌ها و مجموعه‌های آموزشی که می‌خواهند آماده‌سازی آزمون، ورود برگه، بازبینی و گزارش را در یک فضای کاری دنبال کنند.", logoData);
    addPptShot(slide, pptx, "dashboard", 92, 316, 915, 560, "نمای داشبورد معلم", logoData);
    addPptShape(slide, pptx.ShapeType.roundRect, 1058, 314, 770, 180, C.deep);
    addPptShape(slide, pptx.ShapeType.rect, 1058, 314, 8, 180, C.lime);
    addPptText(slide, "اصل طراحی", 1090, 336, 660, 38, { size: 17, bold: true, color: C.lime });
    addPptText(slide, "پیشنهاد مدل، نمرهٔ نهایی نیست.", 1090, 376, 660, 58, { size: 28, bold: true, color: C.white });
    addPptText(slide, "معلم پیش‌نویس را می‌بیند، اصلاح می‌کند و تأیید می‌کند.", 1090, 438, 660, 42, { size: 17, color: "C7DAD1" });
    const values = [
      ["جریان منسجم", "آزمون و بارم ← برگه ← بازبینی ← گزارش"],
      ["کنترل انسانی", "شاهد و هشدار کنار پیشنهاد؛ اصلاح دستی محفوظ"],
      ["ارزیابی محدود", "شروع با دمو؛ پایلوت با دامنه و معیار توافق‌شده"],
    ];
    values.forEach(([title, body], index) => {
      const y = 525 + index * 99;
      addPptShape(slide, pptx.ShapeType.roundRect, 1058, y, 770, 82, C.white, { line: C.line, lineWidth: 0.8 });
      addPptShape(slide, pptx.ShapeType.roundRect, 1761, y + 23, 36, 36, C.mint);
      addPptText(slide, String(index + 1), 1764, y + 25, 30, 30, { size: 15, bold: true, color: C.brand, align: "center", rtl: false });
      addPptText(slide, title, 1090, y + 9, 630, 31, { size: 17, bold: true, color: C.deep });
      addPptText(slide, body, 1090, y + 43, 630, 30, { size: 14, color: C.muted });
    });
    addPptText(slide, "قاب: اسکرین‌شات واقعی از رابط برنامه  ·  عددها و نام‌ها: دادهٔ نمونه", 320, 899, 690, 30, { size: 13, color: C.muted });
  }

  // 03 — actual workflow.
  {
    const slide = pptBase(pptx, 3, "مسیر کار", "یک مسیر، چهار ایستگاه", "هر قاب در این مسیر، تصویر واقعی از همان صفحه در اپ است؛ قاب‌بندی و عنوان‌ها عناصر طراحی ارائه‌اند.", logoData);
    const steps = [
      { key: "questions", title: "۱  آزمون و بارم", body: "تعریف سؤال، کلید و معیار نمره.", cap: "تعریف سؤال و بارم" },
      { key: "upload", title: "۲  ورود برگه", body: "عکس یا PDF و مشخص‌کردن برگهٔ هر دانش‌آموز.", cap: "فهرست برگه‌ها" },
      { key: "review", title: "۳  بازبینی", body: "مقایسهٔ پیشنهاد با برگهٔ اصلی و ثبت اصلاح.", cap: "بازبینی معلم" },
      { key: "reports", title: "۴  گزارش", body: "مشاهدهٔ نتیجهٔ کلاس پس از تأییدها.", cap: "گزارش کلاس" },
    ];
    const cardW = 416;
    const gap = 22;
    steps.forEach((step, index) => {
      const x = W - 92 - cardW - index * (cardW + gap);
      addPptShape(slide, pptx.ShapeType.roundRect, x, 342, cardW, 515, C.white, { line: C.line, lineWidth: 0.8 });
      addPptShot(slide, pptx, step.key, x + 17, 360, cardW - 34, 273, step.cap, logoData);
      addPptShape(slide, pptx.ShapeType.roundRect, x + cardW - 73, 659, 40, 40, C.mint);
      addPptText(slide, String(index + 1), x + cardW - 69, 661, 32, 34, { size: 16, bold: true, color: C.brand, align: "center", rtl: false });
      addPptText(slide, step.title, x + 25, 656, cardW - 110, 43, { size: 20, bold: true, color: C.deep });
      addPptText(slide, step.body, x + 25, 707, cardW - 50, 82, { size: 16, color: C.muted, valign: "top" });
    });
    addPptShape(slide, pptx.ShapeType.roundRect, 95, 894, 1730, 58, "EAF3EE");
    addPptText(slide, "✓  قاب‌ها از اپ واقعی‌اند و تصویر محصولِ ساختگی نیستند؛ دادهٔ داخل آن‌ها صرفاً نمایشی است.", 125, 902, 1670, 42, { size: 15, bold: true, color: C.ink2 });
  }

  // 04 — human review.
  {
    const slide = pptBase(pptx, 4, "کنترل انسانی", "تصمیم آموزشی نزد معلم می‌ماند", "بازبینی، برگهٔ اصلی را کنار پاسخ و نمرهٔ پیشنهادی نگه می‌دارد تا خروجی خودکار به نمرهٔ قطعی تبدیل نشود.", logoData);
    addPptShot(slide, pptx, "review", 92, 326, 930, 565, "بازبینی سؤال‌به‌سؤال", logoData);
    addPptShape(slide, pptx.ShapeType.roundRect, 1065, 314, 763, 592, C.deep);
    addPptPill(slide, pptx, "قاعدهٔ محصول", 1767, 345, { size: 15, width: 150, height: 38, color: C.lime, background: "19493F" });
    addPptText(slide, "هیچ پیشنهاد هوش مصنوعی\nبه‌تنهایی نمرهٔ نهایی نیست.", 1095, 396, 640, 130, { size: 30, bold: true, color: C.white, valign: "top" });
    const points = ["پاسخ و نمرهٔ پیشنهادی، سؤال‌به‌سؤال", "پیوند به همان بخش از برگهٔ اصلی", "هشدار برای ابهام و امکان اصلاح انسانی", "ثبت تأیید یا تغییر توسط معلم"];
    points.forEach((item, index) => {
      const y = 565 + index * 57;
      addPptShape(slide, pptx.ShapeType.roundRect, 1737, y + 3, 30, 30, "23574C");
      addPptText(slide, String(index + 1).padStart(2, "0"), 1739, y + 5, 26, 24, { size: 10, bold: true, color: C.lime, align: "center", rtl: false });
      addPptText(slide, item, 1095, y, 620, 40, { size: 15, bold: true, color: "E4EFE9" });
    });
    addPptText(slide, "«اعتماد مدل» را تضمین صحت یا احتمال کالیبره‌شده نخوانید؛ کیفیت باید در پایلوت مستقل سنجیده شود.", 1095, 810, 630, 70, { size: 13, color: "D7C49D", valign: "top" });
  }

  // 05 — platform screens.
  {
    const slide = pptBase(pptx, 5, "صفحه‌های محصول", "نمایی از رابط واقعی پلتفرم", "سه صفحه از محیط فعلی برنامه؛ قاب‌ها همه با دادهٔ نمونه برچسب خورده‌اند و هیچ عددی نتیجهٔ یک مدرسه نیست.", logoData);
    const cards = [
      { key: "classes", title: "کلاس‌ها و دانش‌آموزان", sub: "ساختار کلاس و فهرست اعضا" },
      { key: "dashboard", title: "داشبورد معلم", sub: "وضعیت آزمون و موارد نیازمند بازبینی" },
      { key: "reports", title: "گزارش کلاس", sub: "توزیع و تحلیل سؤال‌به‌سؤال" },
    ];
    const cardW = 544;
    const gap = 26;
    cards.forEach((item, index) => {
      const x = W - 92 - cardW - index * (cardW + gap);
      addPptShape(slide, pptx.ShapeType.roundRect, x, 330, cardW, 467, C.white, { line: C.line, lineWidth: 0.8 });
      addPptShot(slide, pptx, item.key, x + 15, 345, cardW - 30, 342, item.title, logoData);
      addPptText(slide, item.title, x + 22, 722, cardW - 44, 36, { size: 18, bold: true, color: C.deep });
      addPptText(slide, item.sub, x + 22, 759, cardW - 44, 29, { size: 13, color: C.muted });
    });
    addPptShape(slide, pptx.ShapeType.roundRect, 92, 842, 1736, 86, C.deep);
    addPptText(slide, "جریان‌های قابل مشاهده", 1465, 863, 320, 40, { size: 16, bold: true, color: C.lime });
    const modules = ["آزمون و بارم", "ورود عکس و PDF", "بازبینی", "گزارش و کارنامه"];
    modules.forEach((item, index) => {
      const x = 1330 - index * 302;
      slide.addShape(pptx.ShapeType.ellipse, { x: px(x), y: px(880), w: px(12), h: px(12), fill: { color: C.lime.replace("#", "") }, line: { color: C.lime.replace("#", ""), transparency: 100 } });
      addPptText(slide, item, x - 16, 860, 200, 44, { size: 14, bold: true, color: C.white });
    });
    addPptText(slide, "نام‌ها، آمارها و نمره‌های دیده‌شده نمایشی‌اند؛ این تصاویر عملکرد مشتری یا ارزیابی مدل نیستند.", 430, 940, 1380, 25, { size: 12, color: C.muted });
  }

  // 06 — deployment/data flow.
  {
    const slide = pptBase(pptx, 6, "استقرار و داده", "دو شیوهٔ اجرا؛ یک نکتهٔ مهم دربارهٔ هوش مصنوعی", "ذخیره‌سازی محلی را با پردازش کاملاً محلی اشتباه نگیریم: درخواست AI به اینترنت و Provider پیکربندی‌شده نیاز دارد.", logoData);
    const deployCards = [
      { x: 975, accent: C.blue, label: "APK مستقل Android", title: "روی یک گوشی", body: "دادهٔ کاری در فضای خصوصی همان دستگاه است؛ همگام‌سازی و backup ابری میان گوشی‌ها وجود ندارد. حذف برنامه، دادهٔ محلی را پاک می‌کند.", foot: "یک دستگاه  ·  انتقال داده باید جداگانه برنامه‌ریزی شود" },
      { x: 92, accent: C.brand, label: "وب / چندکاربره", title: "روی سرور محل استقرار", body: "معلم‌ها از مرورگر به همان deployment وصل می‌شوند. فایل‌ها و پایگاه‌داده روی سرور می‌مانند؛ دسترسی، پشتیبان‌گیری و حذف به پیکربندی استقرار وابسته است.", foot: "چندکاربره  ·  HTTPS، backup و عملیات سرور باید تأیید شوند" },
    ];
    deployCards.forEach((card) => {
      addPptShape(slide, pptx.ShapeType.roundRect, card.x, 323, 852, 245, C.white, { line: C.line, lineWidth: 0.8 });
      addPptShape(slide, pptx.ShapeType.rect, card.x, 323, 852, 8, card.accent);
      addPptPill(slide, pptx, card.label, card.x + 823, 345, { size: 14, width: 175, height: 36, color: card.accent, background: card.accent === C.blue ? C.blueBg : C.mint });
      addPptText(slide, card.title, card.x + 30, 390, 790, 44, { size: 22, bold: true, color: C.deep });
      addPptText(slide, card.body, card.x + 30, 438, 790, 70, { size: 14, color: C.muted, valign: "top" });
      addPptText(slide, card.foot, card.x + 30, 525, 790, 28, { size: 12, bold: true, color: card.accent });
    });
    addPptShape(slide, pptx.ShapeType.roundRect, 92, 601, 1736, 177, C.deep);
    addPptText(slide, "مسیر درخواست هوش مصنوعی", 1200, 612, 560, 38, { size: 16, bold: true, color: C.lime });
    const nodes = [
      { x: 1414, title: "برگه و دادهٔ لازم", sub: "تصویر / PDF / اطلاعات آزمون", fill: "214A42", fg: C.white },
      { x: 1005, title: "Runtime نمره", sub: "در وب یا روی همان گوشی", fill: "E4F4ED", fg: C.deep },
      { x: 596, title: "Provider پیکربندی‌شده", sub: "نام/مدل/قرارداد: ⟦تکمیل شود⟧", fill: "214A42", fg: C.white },
      { x: 187, title: "پیشنهاد برای بازبینی", sub: "تأیید یا اصلاح با معلم", fill: "214A42", fg: C.white },
    ];
    nodes.forEach((node) => {
      addPptShape(slide, pptx.ShapeType.roundRect, node.x, 669, 330, 83, node.fill, { line: node.fill === "E4F4ED" ? null : "42655C", lineWidth: 0.7 });
      addPptText(slide, node.title, node.x + 8, 678, 314, 29, { size: 15, bold: true, color: node.fg, align: "center" });
      addPptText(slide, node.sub, node.x + 8, 710, 314, 25, { size: 11, color: node.fill === "E4F4ED" ? C.muted : "C2D5CC", align: "center" });
    });
    [1378, 969, 560].forEach((x) => addPptText(slide, "←", x - 20, 687, 40, 44, { size: 23, bold: true, color: C.lime, align: "center" }));
    addPptShape(slide, pptx.ShapeType.roundRect, 92, 809, 1736, 101, C.amberBg);
    addPptShape(slide, pptx.ShapeType.rect, 1818, 809, 7, 101, C.amber);
    addPptText(slide, "پیش از دادهٔ واقعی", 1230, 817, 540, 30, { size: 15, bold: true, color: "76551D" });
    addPptText(slide, "محتوای لازم از برگه و اطلاعات آزمون به Provider ارسال می‌شود؛ منطقهٔ پردازش، ماندگاری، استفادهٔ ثانویه و روش حذف باید از تنظیمات و قرارداد همان سرویس تأیید شوند.", 125, 850, 1640, 47, { size: 14, color: "745F3A", valign: "top" });
  }

  // 07 — pilot design.
  {
    const slide = pptBase(pptx, 7, "طرح ارزیابی", "پایلوت کوچک، با معیارهای پیش از شروع", "این پیشنهاد، آزمون کنترل‌شده است؛ نه ادعای صرفه‌جویی، دقت یا آمادگی تولید. دامنه و مدت را مدرسه و مالک محصول تعیین می‌کنند.", logoData);
    const steps = [
      { title: "دامنه و مجوز", tag: "پیش از شروع", body: "مدرسه، درس، کاربران، نسخه، دادهٔ مجاز و مالک تصمیم را مکتوب کنید." },
      { title: "دموی داده‌نمونه", tag: "آزمون مسیر", body: "مسیر کامل را از تعریف آزمون تا گزارش، بدون دادهٔ دانش‌آموز تمرین کنید." },
      { title: "اجرای محدود", tag: "پایلوت", body: "نمرهٔ مرجع را مستقل ثبت کنید؛ همهٔ پیشنهادها با معلم بازبینی شوند." },
      { title: "گزارش و تصمیم", tag: "پس از اجرا", body: "اصلاح‌ها، زمان، هزینه و موارد ناقص را با تعریف روشن اندازه بگیرید." },
    ];
    const cardW = 416;
    const gap = 22;
    steps.forEach((step, index) => {
      const x = W - 92 - cardW - index * (cardW + gap);
      addPptShape(slide, pptx.ShapeType.roundRect, x, 342, cardW, 355, C.white, { line: C.line, lineWidth: 0.8 });
      addPptText(slide, String(index + 1).padStart(2, "0"), x + 30, 360, 200, 57, { size: 35, bold: true, color: "D6E5DC", rtl: false });
      addPptPill(slide, pptx, step.tag, x + cardW - 24, 444, { size: 13, width: 130, height: 34 });
      addPptText(slide, step.title, x + 24, 487, cardW - 48, 43, { size: 21, bold: true, color: C.deep });
      addPptText(slide, step.body, x + 24, 538, cardW - 48, 118, { size: 15, color: C.muted, valign: "top" });
    });
    addPptShape(slide, pptx.ShapeType.roundRect, 92, 738, 851, 135, "EAF3EE");
    addPptText(slide, "چه چیزی را می‌سنجیم؟", 120, 755, 780, 36, { size: 17, bold: true, color: C.deep });
    addPptText(slide, "موارد قابل‌پردازش، نوع و تعداد اصلاح‌ها، زمان کار، هزینهٔ Provider و خطاهای فنی — با مخرج و دامنهٔ مشخص.", 120, 797, 780, 58, { size: 14, color: C.muted, valign: "top" });
    addPptShape(slide, pptx.ShapeType.roundRect, 977, 738, 851, 135, C.amberBg);
    addPptText(slide, "چه چیزی را پیشاپیش وعده نمی‌دهیم؟", 1005, 755, 780, 36, { size: 17, bold: true, color: "74591F" });
    addPptText(slide, "درصد دقت، کاهش زمان، نرخ خطای تعمیم‌پذیر یا نتیجهٔ یک مدرسه برای همهٔ درس‌ها.", 1005, 797, 780, 58, { size: 14, color: "755F36", valign: "top" });
    addPptShape(slide, pptx.ShapeType.roundRect, 92, 895, 1736, 48, C.deep);
    addPptText(slide, "خروجی مورد انتظار: گزارش محدود به دامنهٔ پایلوت + تصمیم ادامه / اصلاح / توقف", 125, 900, 1660, 38, { size: 15, bold: true, color: C.white });
  }

  // 08 — decisions / CTA.
  {
    const slide = pptBase(pptx, 8, "گام بعد", "پیش از زمان‌بندی و هزینه، این موارد را نهایی کنیم", "این فایل پیش‌نویس است؛ تا زمان تکمیل موارد زیر، دمو، پایلوت، پشتیبانی یا سیاست داده قطعی تلقی نمی‌شوند.", logoData);
    const decisions = [
      ["01", "مخاطب و دامنه", "⟦مدرسه، درس، کاربران و بازهٔ زمانی⟧"],
      ["02", "نسخه و استقرار", "⟦وب/چندکاربره یا APK مستقل Android⟧"],
      ["03", "Provider و داده", "⟦مدل، منطقه، ماندگاری و قرارداد تأیید شود⟧"],
      ["04", "مالک و پشتیبانی", "⟦مسئول استقرار و راه تماس رسمی⟧"],
    ];
    decisions.forEach(([number, title, desc], index) => {
      const x = index % 2 === 0 ? 529 : 92;
      const y = index < 2 ? 340 : 475;
      addPptShape(slide, pptx.ShapeType.roundRect, x, y, 407, 112, C.white, { line: C.line, lineWidth: 0.8 });
      addPptShape(slide, pptx.ShapeType.roundRect, x + 340, y + 18, 43, 43, C.mint);
      addPptText(slide, number, x + 344, y + 22, 35, 33, { size: 12, bold: true, color: C.brand, align: "center", rtl: false });
      addPptText(slide, title, x + 23, y + 15, 305, 35, { size: 16, bold: true, color: C.deep });
      addPptText(slide, desc, x + 23, y + 54, 305, 50, { size: 12, color: C.muted, valign: "top" });
    });
    addPptShape(slide, pptx.ShapeType.roundRect, 977, 326, 851, 422, C.deep);
    addPptBrand(slide, pptx, 1718, 356, 0.78, true, logoData);
    addPptText(slide, "از یک دمو با دادهٔ نمونه", 1090, 448, 675, 44, { size: 23, bold: true, color: C.lime });
    addPptText(slide, "شروع کنیم.", 1090, 494, 675, 64, { size: 37, bold: true, color: C.white });
    addPptText(slide, "پس از تأیید دامنه و سیاست داده، دمو یا پایلوت را با معیارهای ازپیش‌توافق‌شده برنامه‌ریزی کنید.", 1090, 564, 675, 91, { size: 16, color: "D0E1D9", valign: "top" });
    addPptShape(slide, pptx.ShapeType.line, 1080, 676, 700, 0, C.deep, { line: "396157", lineWidth: 1 });
    addPptText(slide, "راه تماس / لینک دمو", 1090, 688, 675, 28, { size: 13, color: "A9C2B7" });
    addPptText(slide, "⟦پس از تأیید مالک محصول درج شود⟧", 1090, 718, 675, 29, { size: 14, bold: true, color: C.white });
    addPptShape(slide, pptx.ShapeType.roundRect, 92, 637, 844, 111, "EAF3EE");
    addPptText(slide, "پیش‌نیاز انتشار پیشنهاد", 120, 648, 780, 31, { size: 14, bold: true, color: C.brand });
    addPptText(slide, "نام مخاطب، هزینه، زمان‌بندی، لینک دمو، پشتیبانی و سیاست داده هنوز تأیید نشده‌اند. این فایل ادعای ثبت یا انتشار در Google Play / بازار ندارد.", 120, 680, 780, 61, { size: 12, color: C.muted, valign: "top" });
  }

  // 09 — technical appendix, live-run estimate and limitations.
  {
    const slide = pptBase(pptx, 9, "پیوست فنی · پژوهشی", "زمان آموزش OCR؛ جدا از قابلیت محصول", "مدل CRNN فارسیِ ترکیبی در مسیر فعلی تصحیح نمره فعال نیست. این زمان‌بندی برآورد اجراست، نه وعدهٔ عرضه یا نتیجهٔ دقت.", logoData);
    addPptShape(slide, pptx.ShapeType.roundRect, 92, 322, 1067, 585, C.white, { line: C.line, lineWidth: 0.8 });
    addPptPill(slide, pptx, "برآورد از progress واقعی", 1118, 346, { size: 14, width: 220, height: 38 });
    addPptText(slide, "نقطهٔ اندازه‌گیری گزارش‌شده", 150, 390, 920, 31, { size: 17, bold: true, color: C.deep });
    addPptText(slide, "آخرین بررسی API: run هنوز in_progress بود؛ شمار batch زنده تأیید نشد.", 150, 422, 920, 26, { size: 11, color: C.muted });
    addPptShape(slide, pptx.ShapeType.roundRect, 126, 453, 994, 102, "F2F7F3");
    addPptText(slide, "Epoch 1 / 20", 150, 462, 380, 38, { size: 16, bold: true, color: C.deep, rtl: false });
    addPptText(slide, "Batch 1,300 / 2,016", 150, 501, 600, 38, { size: 15, color: C.ink2, rtl: false });
    addPptText(slide, "elapsed_s = 2,498", 790, 483, 300, 42, { size: 15, bold: true, color: C.brand, align: "left", rtl: false });
    const calculations = [
      ["نرخ مشاهده‌شده", "2,498 s ÷ 1,300 batches = 1.9215 s / batch"],
      ["مدت یک epoch", "2,016 batches × 1.9215 s = 3,874 s ≈ 64.6 min"],
      ["آموزش خام ۲۰ epoch", "20 × 2,016 × 1.9215 s = 77,476 s ≈ 21 h 31 min"],
    ];
    calculations.forEach(([title, value], index) => {
      const y = 587 + index * 79;
      addPptText(slide, title, 150, y, 920, 29, { size: 15, bold: true, color: C.muted });
      addPptText(slide, value, 150, y + 30, 920, 38, { size: index === 2 ? 13 : 14, bold: true, color: index === 2 ? C.brand : C.deep, rtl: false, align: "left" });
      if (index < calculations.length - 1) addPptShape(slide, pptx.ShapeType.line, 140, y + 68, 975, 0, C.white, { line: C.line, lineWidth: 0.7 });
    });
    addPptShape(slide, pptx.ShapeType.roundRect, 126, 843, 994, 42, C.mint);
    addPptText(slide, "برآورد تقریبی تا snapshot 0082", 750, 848, 345, 32, { size: 11, bold: true, color: C.brand });
    addPptText(slide, "epoch 2: ≈570 / 2,016 batches  |  ≈28%  |  ≈20h 08m raw remaining", 145, 848, 580, 32, { size: 13, bold: true, color: C.brand, rtl: false, align: "left" });

    addPptShape(slide, pptx.ShapeType.roundRect, 1189, 322, 639, 585, C.deep);
    addPptPill(slide, pptx, "محدودیت‌ها و ادامهٔ کار", 1785, 346, { size: 14, width: 225, height: 38, color: C.lime, background: "1B4A40" });
    addPptText(slide, "این run کامل نمی‌شود در یک گام.", 1220, 395, 545, 54, { size: 19, bold: true, color: C.white });
    const cautions = [
      ["۳۰۰ دقیقه", "حدّ زمانی گام train؛ job سقف ۳۶۰ دقیقه دارد."],
      ["ادامه دستی", "checkpoint برای resume طراحی شده؛ run تازه خودکار شروع نمی‌شود. برای ادامه، resume_run_id لازم است."],
      ["نه ارزیابی مستقل", "تمام ردیف‌های هر دو منبع در آموزش‌اند؛ holdout و سنجهٔ CER/WER مستقل نداریم."],
      ["نه قابلیت محصول", "این CRNN در مسیر grading فعال نیست؛ دقت یا زمان عرضه ادعا نمی‌شود."],
    ];
    cautions.forEach(([label, body], index) => {
      const y = 461 + index * 96;
      addPptShape(slide, pptx.ShapeType.roundRect, 1740, y + 2, 30, 30, "24574C");
      addPptText(slide, String(index + 1).padStart(2, "0"), 1743, y + 5, 24, 24, { size: 9, bold: true, color: C.lime, align: "center", rtl: false });
      addPptText(slide, label, 1220, y, 500, 29, { size: 14, bold: true, color: C.lime });
      addPptText(slide, body, 1220, y + 30, 500, 59, { size: 11, color: "D3E2DA", valign: "top" });
    });
    addPptText(slide, "پیشرفت نزدیک به snapshot از زمان step برآورد شده، نه batch زندهٔ مستقیم؛ لاگ run درحال اجرا در دسترس نبود و دانلود artifact با EOF شکست خورد.", 285, 924, 1500, 32, { size: 11, color: C.muted });
  }
  return pptx;
}

async function main() {
  const loaded = await Promise.all(Object.entries(SHOT_PATHS).map(async ([key, file]) => [key, await loadImage(file)]));
  Object.assign(images, Object.fromEntries(loaded));
  brandImage = await loadImage(BRAND_PATH);

  const canvases = slideDrawers.map((draw) => draw());
  if (canvases.length !== 9 || canvases.some((canvas) => canvas.width !== W || canvas.height !== H)) {
    throw new Error("slide canvas validation failed");
  }
  if (PREVIEW_DIR) {
    fs.mkdirSync(PREVIEW_DIR, { recursive: true });
    canvases.forEach((canvas, index) => fs.writeFileSync(path.join(PREVIEW_DIR, `slide-${String(index + 1).padStart(2, "0")}.png`), canvas.toBuffer("image/png")));
  }
  await writePdf(canvases);

  const logoCanvas = createCanvas(128, 128);
  logoCanvas.getContext("2d").drawImage(brandImage, 0, 0, 128, 128);
  const logoData = `data:image/png;base64,${logoCanvas.toBuffer("image/png").toString("base64")}`;
  const pptx = makePptx(logoData);
  await pptx.writeFile({ fileName: OUTPUT_PPTX, compression: true });

  const pdfSize = fs.statSync(OUTPUT_PDF).size;
  const pptxSize = fs.statSync(OUTPUT_PPTX).size;
  if (pdfSize < 300_000 || pptxSize < 300_000) throw new Error("a generated deliverable is unexpectedly small");
  console.log(`Built ${path.relative(process.cwd(), OUTPUT_PDF)} (${(pdfSize / 1024 / 1024).toFixed(1)} MiB)`);
  console.log(`Built ${path.relative(process.cwd(), OUTPUT_PPTX)} (${(pptxSize / 1024 / 1024).toFixed(1)} MiB; editable PowerPoint elements)`);
  console.log(`Slides: ${canvases.length}; real UI captures: ${Object.keys(images).length}; page size: 16:9`);
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
