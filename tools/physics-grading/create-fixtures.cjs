#!/usr/bin/env node
"use strict";

/* Create clean, typeset answer sheets from the transcribed Dey 1401 sample scenarios. */
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
const scenario = require("./scenario.json");

const ROOT = path.resolve(__dirname, "../..");
const FONT = path.join(ROOT, "node_modules/@fontsource-variable/vazirmatn/files/vazirmatn-arabic-wght-normal.woff2");
if (!fs.existsSync(FONT)) throw new Error("Vazirmatn is missing; install dependencies before creating sample sheets.");
GlobalFonts.registerFromPath(FONT, "Vazirmatn");

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? path.resolve(process.argv[index + 1]) : fallback;
}
const OUT_DIR = argValue("--dir", path.join(__dirname, "fixtures"));
const WIDTH = 1240;
const MARGIN = 64;
const CARD_HEIGHT = 190;
const CARD_GAP = 18;
const HEADER_HEIGHT = 310;
const FOOTER_HEIGHT = 90;
const HEIGHT = HEADER_HEIGHT + scenario.questions.length * CARD_HEIGHT + (scenario.questions.length - 1) * CARD_GAP + FOOTER_HEIGHT;
const C = {
  bg: "#f4f7f6",
  paper: "#ffffff",
  ink: "#173b35",
  body: "#2e4641",
  muted: "#6c807a",
  line: "#dce7e2",
  accent: "#285ca8",
  accentPale: "#eef4ff",
  blank: "#72807b",
};

function roundedRect(ctx, x, y, width, height, radius, fill, stroke, strokeWidth = 1) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.lineWidth = strokeWidth; ctx.strokeStyle = stroke; ctx.stroke(); }
}

function text(ctx, value, x, y, { size = 27, weight = 400, color = C.body, align = "right", direction = "rtl" } = {}) {
  ctx.font = `${weight} ${size}px Vazirmatn`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "alphabetic";
  ctx.direction = direction;
  ctx.lang = direction === "rtl" ? "fa" : "en";
  ctx.fillText(String(value), x, y);
}

function wrap(ctx, value, maxWidth, size, weight = 450) {
  ctx.font = `${weight} ${size}px Vazirmatn`;
  const words = String(value).trim().split(/\s+/);
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && ctx.measureText(candidate).width > maxWidth) {
      lines.push(current);
      current = word;
    } else current = candidate;
  }
  if (current) lines.push(current);
  return lines;
}

function persianDigits(value) {
  return String(value).replace(/\d/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);
}

function renderStudent(student) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.fillStyle = C.paper;
  ctx.fillRect(24, 24, WIDTH - 48, HEIGHT - 48);
  roundedRect(ctx, 24, 24, WIDTH - 48, HEIGHT - 48, 22, null, C.line, 2);
  ctx.fillStyle = C.accent;
  ctx.fillRect(26, 26, WIDTH - 52, 12);

  text(ctx, "برگهٔ پاسخ نمونه — دادهٔ ساختگی برای ارزیابی دقت", WIDTH - MARGIN, 92, { size: 23, weight: 500, color: C.muted });
  text(ctx, "فیزیک ۳ · امتحان نهایی دی ۱۴۰۱", WIDTH - MARGIN, 158, { size: 38, weight: 750, color: C.ink });
  text(ctx, `نام: ${student.name}`, WIDTH - MARGIN, 222, { size: 25, weight: 600, color: C.accent });
  text(ctx, `کد نمونه: ${student.code}`, MARGIN, 222, { size: 24, weight: 600, color: C.accent, align: "left" });
  text(ctx, "پاسخ‌ها فقط برای سؤال‌های منتخب نوشته شده‌اند؛ بخش خالی یعنی پاسخی ثبت نشده است.", WIDTH - MARGIN, 272, { size: 20, color: C.muted });

  const cardX = MARGIN;
  const cardWidth = WIDTH - MARGIN * 2;
  const contentX = cardX + cardWidth - 26;
  const maxTextWidth = cardWidth - 60;
  for (const [index, question] of scenario.questions.entries()) {
    const y = HEADER_HEIGHT + index * (CARD_HEIGHT + CARD_GAP);
    const answer = student.answers[index] || "بدون پاسخ.";
    const unanswered = /^بدون پاسخ/.test(answer);
    roundedRect(ctx, cardX, y, cardWidth, CARD_HEIGHT, 16, C.paper, C.line, 2);
    roundedRect(ctx, cardX + cardWidth - 184, y + 15, 158, 38, 12, C.accentPale, null);
    text(ctx, `سؤال ${persianDigits(question.number)}`, cardX + cardWidth - 42, y + 42, { size: 21, weight: 700, color: C.accent });

    const size = 25;
    const lines = wrap(ctx, answer, maxTextWidth, size, 500);
    const lineHeight = 39;
    const maxLines = Math.floor((CARD_HEIGHT - 78) / lineHeight);
    const shown = lines.slice(0, maxLines);
    if (lines.length > maxLines) shown[maxLines - 1] = `${shown[maxLines - 1].slice(0, 65)}…`;
    shown.forEach((line, lineIndex) => text(ctx, line, contentX, y + 100 + lineIndex * lineHeight, {
      size,
      weight: unanswered ? 450 : 550,
      color: unanswered ? C.blank : C.body,
    }));
  }

  text(ctx, "نمونهٔ مصنوعی؛ هیچ پاسخ یا دادهٔ دانش‌آموز واقعی در این آزمون نیست.", WIDTH / 2, HEIGHT - 56, {
    size: 18,
    color: C.muted,
    align: "center",
  });
  return canvas.toBuffer("image/png");
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const student of scenario.students) {
  const name = `${student.id}.png`;
  const bytes = renderStudent(student);
  const target = path.join(OUT_DIR, name);
  fs.writeFileSync(target, bytes);
  console.log(`${name}: ${bytes.length.toLocaleString("en-US")} bytes`);
}
console.log(`Created ${scenario.students.length} synthetic sample sheets in ${OUT_DIR}`);
