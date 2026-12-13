#!/usr/bin/env node
"use strict";

/*
 * Builds a printable answer sheet whose correct score is known in advance.
 *
 * The point is to have something to grade that is not a guess: five questions, each with a written
 * answer, and a marking key printed in the same file. Whatever the platform comes back with can be
 * compared against those five numbers — that is what makes a run a test rather than a demo.
 *
 * It is deliberately a *scanned-looking* sheet (handwritten values rendered as text on ruled lines)
 * because the interesting path on a Plesk host is the one that rasterises: a digital PDF with a text
 * layer is read exactly and skips the image route entirely, so it would prove nothing about pdf.js,
 * canvas, memory or the outbound budget.
 *
 *   node tools/test-sheet.cjs --out /tmp/sheet.pdf [--pages 3]
 *
 * Writes a PDF and prints the marking key. No network, no browser, no fonts to install: pdf-lib is
 * already a dependency and uses the standard Helvetica it ships with.
 */
const fs = require("node:fs");
const path = require("node:path");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const OUT = path.resolve(flag("out", path.join(require("node:os").tmpdir(), "nomreh-test-sheet.pdf")));
const PAGES = Math.max(1, Number(flag("pages", "2")));

/*
 * The five questions, the student's answers, and what a correct marking must award.
 *
 * Latin script, deliberately: PDF's standard fonts can only encode WinAnsi, and pdf-lib refuses a
 * Persian digit rather than drawing a blank (measured: "WinAnsi cannot encode ۲"). Embedding a Persian
 * font would add a binary dependency to a test tool. The platform's Persian handling is exercised by
 * the product's own screenshots and tests; what this sheet measures is the upload → rasterise → model
 * → score path, which is script-independent.
 */
const QUESTIONS = [
  { number: 1, prompt: "2 + 3 = ?", answer: "5", max: 2, awarded: 2 },
  { number: 2, prompt: "7 x 8 = ?", answer: "56", max: 2, awarded: 2 },
  { number: 3, prompt: "Capital of Iran?", answer: "Tehran", max: 2, awarded: 2 },
  { number: 4, prompt: "15 - 9 = ?", answer: "4", max: 2, awarded: 0 },
  { number: 5, prompt: "Planet closest to the Sun?", answer: "Venus", max: 2, awarded: 0 },
];
const TOTAL = QUESTIONS.reduce((sum, q) => sum + q.awarded, 0);
const MAX = QUESTIONS.reduce((sum, q) => sum + q.max, 0);

async function main() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const margin = 56;

  for (let pageIndex = 0; pageIndex < PAGES; pageIndex += 1) {
    const page = pdf.addPage([595.28, 841.89]); // A4
    const { width, height } = page.getSize();
    const top = height - margin;
    let y = top;

    if (pageIndex === 0) {
      page.drawText("Nomreh test sheet / answer paper", { x: margin, y, size: 16, font: bold, color: rgb(0.09, 0.16, 0.41) });
      y -= 22;
      page.drawText("Student: TEST STUDENT      Code: 90001      Subject: Mathematics", { x: margin, y, size: 10, font });
      y -= 26;
      for (const question of QUESTIONS) {
        page.drawText(`Q${question.number}. ${question.prompt}`, { x: margin, y, size: 12, font: bold });
        y -= 18;
        // The written answer sits on a ruled line, the way a filled-in paper looks.
        page.drawLine({ start: { x: margin, y: y - 3 }, end: { x: width - margin, y: y - 3 }, thickness: 0.5, color: rgb(0.6, 0.6, 0.6) });
        page.drawText(`Answer: ${question.answer}`, { x: margin + 6, y, size: 12, font });
        y -= 42;
      }
      y -= 6;
      page.drawText(`Total awarded: ${TOTAL} / ${MAX}`, { x: margin, y, size: 11, font });
    } else {
      /*
       * A second page exists only to make the file multi-page, so the run exercises page grouping
       * rather than a single image. It carries working-out lines, not new questions.
       */
      page.drawText(`Working page ${pageIndex + 1}`, { x: margin, y, size: 13, font: bold });
      y -= 28;
      for (let line = 0; line < 18; line += 1) {
        page.drawLine({ start: { x: margin, y }, end: { x: width - margin, y }, thickness: 0.4, color: rgb(0.75, 0.75, 0.75) });
        y -= 32;
      }
    }
  }

  const bytes = await pdf.save();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, bytes);
  console.log(`test sheet: ${OUT}`);
  console.log(`  pages   ${PAGES}`);
  console.log(`  bytes   ${bytes.length}`);
  console.log(`  correct score  ${TOTAL} / ${MAX}`);
  for (const question of QUESTIONS) console.log(`    Q${question.number}  answer "${question.answer}"  awarded ${question.awarded}/${question.max}`);
}

main().catch((error) => {
  console.error(`could not build the sheet: ${error.message}`);
  process.exit(1);
});
