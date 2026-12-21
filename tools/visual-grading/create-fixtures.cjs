#!/usr/bin/env node
"use strict";

/* Generate clean, print-like Persian PNGs for the visual grading integration test. */
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");

const ROOT = path.resolve(__dirname, "../..");
const FIXTURES = path.join(__dirname, "fixtures");
const SCENARIO = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8"));
const FONT = path.join(ROOT, "node_modules/@fontsource-variable/vazirmatn/files/vazirmatn-arabic-wght-normal.woff2");
if (!fs.existsSync(FONT)) throw new Error("Vazirmatn is missing; run npm install before creating the visual fixtures.");
GlobalFonts.registerFromPath(FONT, "Vazirmatn");

const WIDTH = 1240;
const HEIGHT = 1697;
const MARGIN = 72;
const COLORS = {
  paper: "#ffffff",
  page: "#f7faf8",
  ink: "#173b35",
  body: "#344b46",
  muted: "#71827e",
  line: "#dce7e2",
  green: "#08795e",
  greenPale: "#eaf6f1",
  blue: "#285ca8",
  bluePale: "#eef4ff",
  option: "#fbfdfc",
  red: "#9c4949",
};
const LETTERS = ["الف", "ب", "ج", "د", "ه", "و"];
const persianDigits = (value) => String(value).replace(/\d/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);

function roundedRect(ctx, x, y, width, height, radius, fill, stroke, strokeWidth = 1) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.lineWidth = strokeWidth;
    ctx.strokeStyle = stroke;
    ctx.stroke();
  }
}

function text(ctx, value, x, y, options = {}) {
  const { size = 28, weight = 400, color = COLORS.body, align = "right", direction = "rtl", maxWidth } = options;
  ctx.font = `${weight} ${size}px Vazirmatn`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "alphabetic";
  ctx.direction = direction;
  ctx.lang = direction === "rtl" ? "fa" : "en";
  ctx.fillText(String(value), x, y, maxWidth);
}

function roundedOption(ctx, x, y, width, height, label, answer, selected, accent) {
  roundedRect(ctx, x, y, width, height, 15, selected ? accent.pale : COLORS.option, selected ? accent.color : COLORS.line, 2);
  const centerX = x + width - 32;
  const centerY = y + height / 2;
  ctx.beginPath();
  ctx.arc(centerX, centerY, 12, 0, Math.PI * 2);
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = selected ? accent.color : "#9caaa5";
  ctx.fillStyle = selected ? accent.color : COLORS.paper;
  ctx.fill();
  ctx.stroke();
  if (selected) {
    ctx.beginPath();
    ctx.moveTo(centerX - 5, centerY);
    ctx.lineTo(centerX - 1, centerY + 4);
    ctx.lineTo(centerX + 6, centerY - 5);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = COLORS.paper;
    ctx.stroke();
  }
  text(ctx, `${label}) ${answer}`, centerX - 20, y + 34, {
    size: 23,
    weight: selected ? 700 : 500,
    color: selected ? accent.color : COLORS.body,
    maxWidth: width - 75,
  });
}

function renderPage({ title, subtitle, person, personCode, selectedAnswers, answerKey = false }) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = COLORS.page;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.fillStyle = COLORS.paper;
  ctx.fillRect(28, 28, WIDTH - 56, HEIGHT - 56);
  roundedRect(ctx, 28, 28, WIDTH - 56, HEIGHT - 56, 24, null, COLORS.line, 2);
  ctx.fillStyle = answerKey ? COLORS.green : COLORS.blue;
  ctx.fillRect(30, 30, WIDTH - 60, 14);

  text(ctx, "نمونهٔ آزمایشی پلتفرم نمره", WIDTH - MARGIN, 102, { size: 23, weight: 500, color: COLORS.muted });
  text(ctx, title, WIDTH - MARGIN, 171, { size: 43, weight: 700, color: COLORS.ink });
  text(ctx, subtitle, WIDTH - MARGIN, 226, { size: 25, weight: 500, color: answerKey ? COLORS.green : COLORS.blue });
  text(ctx, `${SCENARIO.subject}  •  ${persianDigits(SCENARIO.questions.length)} سؤال  •  ${persianDigits(SCENARIO.questions.reduce((sum, question) => sum + question.maxScore, 0))} نمره`, WIDTH - MARGIN, 275, { size: 22, color: COLORS.muted });

  roundedRect(ctx, MARGIN, 307, WIDTH - MARGIN * 2, 70, 14, answerKey ? COLORS.greenPale : COLORS.bluePale, null);
  text(ctx, `نام: ${person}`, WIDTH - MARGIN - 26, 353, { size: 25, weight: 600, color: COLORS.ink });
  text(ctx, `کد دانش‌آموزی: ${personCode}`, MARGIN + 26, 353, { size: 24, weight: 600, color: COLORS.ink, align: "left", direction: "rtl" });

  text(ctx, answerKey ? "کلید پاسخ رسمی — گزینهٔ مشخص‌شده پاسخ درست است." : "برای هر سؤال یک گزینه علامت زده شده است.", WIDTH - MARGIN, 414, { size: 22, color: COLORS.muted });

  const cardX = MARGIN;
  const cardW = WIDTH - MARGIN * 2;
  const cardH = 286;
  const gap = 20;
  const startY = 442;
  const optionW = 488;
  const leftOptionX = cardX + 28;
  const rightOptionX = cardX + cardW - 28 - optionW;
  const accent = answerKey ? { color: COLORS.green, pale: COLORS.greenPale } : { color: COLORS.blue, pale: COLORS.bluePale };

  for (const [questionIndex, question] of SCENARIO.questions.entries()) {
    const y = startY + questionIndex * (cardH + gap);
    roundedRect(ctx, cardX, y, cardW, cardH, 18, COLORS.paper, COLORS.line, 2);
    roundedRect(ctx, cardX + cardW - 252, y + 20, 224, 42, 13, answerKey ? COLORS.greenPale : COLORS.bluePale, null);
    text(ctx, `سؤال ${persianDigits(question.number)}  •  ${persianDigits(question.maxScore)} نمره`, cardX + cardW - 46, y + 49, { size: 20, weight: 700, color: accent.color });
    text(ctx, question.prompt, cardX + cardW - 34, y + 105, { size: 29, weight: 650, color: COLORS.ink, maxWidth: cardW - 86 });

    const selected = selectedAnswers[questionIndex];
    for (const [optionIndex, option] of question.options.entries()) {
      const col = optionIndex % 2;
      const row = Math.floor(optionIndex / 2);
      const x = col === 0 ? rightOptionX : leftOptionX;
      const optionY = y + 126 + row * 55;
      roundedOption(ctx, x, optionY, optionW, 46, LETTERS[optionIndex] || persianDigits(optionIndex + 1), option, option === selected, accent);
    }

    ctx.beginPath();
    ctx.moveTo(cardX + 28, y + cardH - 39);
    ctx.lineTo(cardX + cardW - 28, y + cardH - 39);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#e8efec";
    ctx.stroke();
    text(ctx, `${answerKey ? "پاسخ کلید" : "پاسخ ثبت‌شده"}: ${selected}`, cardX + cardW - 35, y + cardH - 12, { size: 19, weight: 650, color: accent.color });
  }

  text(ctx, answerKey ? "پایان برگهٔ سؤال و کلید پاسخ" : "پایان پاسخ‌نامهٔ دانش‌آموز", WIDTH / 2, HEIGHT - 74, { size: 19, weight: 500, color: COLORS.muted, align: "center" });
  return canvas.toBuffer("image/png");
}

function write(name, bytes) {
  fs.writeFileSync(path.join(FIXTURES, name), bytes);
  console.log(`${name}: ${bytes.length.toLocaleString("en-US")} bytes`);
}

fs.mkdirSync(FIXTURES, { recursive: true });
const keyAnswers = SCENARIO.questions.map((question) => question.answer);
write(
  SCENARIO.answerKeyFile,
  renderPage({
    title: "برگهٔ سؤال و کلید پاسخ",
    subtitle: "تصویر ورودیِ سؤال‌ها و پاسخ‌نامهٔ معلم",
    person: "کلید رسمی آزمون",
    personCode: "ANSWER-KEY",
    selectedAnswers: keyAnswers,
    answerKey: true,
  }),
);
for (const student of SCENARIO.students) {
  write(
    student.file,
    renderPage({
      title: "برگهٔ پاسخ دانش‌آموز",
      subtitle: "پاسخ‌های علامت‌خورده برای تصحیح آزمایشی",
      person: student.name,
      personCode: student.code,
      selectedAnswers: student.answers,
    }),
  );
}
console.log(`Created ${SCENARIO.students.length + 1} visual fixtures in ${FIXTURES}`);
