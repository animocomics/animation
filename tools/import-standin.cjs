#!/usr/bin/env node
/**
 * A local stand-in for the *question-import* call, next to `grade-standin.cjs` for grading.
 *
 * The grading stand-in answers with a fixed sheet because grading is a judgement: there is no
 * correct score to compute here, and pretending otherwise would be inventing a result. Import is
 * the opposite. When the platform sends a digital PDF's text layer, the correct answer *is* the
 * text that arrived — so this server can genuinely obey the instruction and turn the document it
 * was given into the question list it describes. That makes the end-to-end run measure something:
 * the questions in the finished draft must be the questions in the file.
 *
 * It is deliberately simple and deliberately honest about it:
 *
 *  - it reads the document the product sent, page marker by page marker (or, on the vision path,
 *    answers from the manifest without pretending to see pixels);
 *  - it emits the same shape the product's schema requires, through the same JSON-schema field, so
 *    the product's own normaliser is what accepts it;
 *  - it never invents a question number the document did not show.
 *
 *   node tools/import-standin.cjs                                 # 127.0.0.1:4871
 *   NOMREH_GRADE_STANDIN=http://127.0.0.1:4871 npm run dev
 *
 * Like the grading stand-in it is only reachable because the app refuses a plain-HTTP provider host
 * that is not on this machine. It is not a model, and the app never claims it is: the tool that
 * runs it prints where the questions came from.
 */
const http = require("node:http");

const PORT = Number(process.env.STANDIN_PORT || 4871);
const HOST = process.env.STANDIN_HOST || "127.0.0.1";
const LOG = process.env.STANDIN_LOG || "";

/** The exam rows in the extracted text look like `1 ... 0/75` — number, wording, mark at the end. */
function rowsFromDocument(document) {
  const rows = [];
  for (const line of document.split(/\n+/)) {
    const trimmed = line.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;
    // A question row starts with its number, then has wording: `2 شکل زیر نمودار ...`.
    const match = /^(\d{1,3})\s+(\S.*)$/.exec(trimmed);
    if (!match) continue;
    const number = Number(match[1]);
    if (number < 1 || number > 60) continue;
    const body = match[2].trim();
    // A run of two characters is a fraction, not a question: `5 7 / 0`.
    if (body.replace(/\s/g, "").length < 12) continue;
    rows.push({ number, body });
  }
  // Two rows with the same number are the two halves of one multi-part question (`الف)` / `ب)`).
  const byNumber = new Map();
  for (const row of rows) {
    const existing = byNumber.get(row.number);
    if (existing) existing.body = `${existing.body}\n${row.body}`;
    else byNumber.set(row.number, { ...row });
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

/** The last fraction on a line is the row's mark: the paper prints the بارم in a right-hand column. */
function markOf(body) {
  const fractions = [...body.matchAll(/(\d{1,2})\s*\/\s*(\d{1,2})/g)];
  if (!fractions.length) return 0.5;
  const last = fractions[fractions.length - 1];
  const mark = Number(last[1]) / Number(last[2]);
  return Number.isFinite(mark) && mark > 0 && mark <= 20 ? Math.round(mark * 100) / 100 : 0.5;
}

function questionFrom(row) {
  return {
    number: row.number,
    type: "short_answer",
    prompt: row.body.slice(0, 1900),
    maxScore: markOf(row.body),
    // The paper carries the answer key on the same page for these rows only as a rubric, and this
    // stand-in cannot decide a physics answer: it says so with `complete: false`, which is the
    // platform's own way of asking for a human eye rather than inventing an answer.
    answer: "",
    options: [],
    acceptedAnswers: [],
    rubric: [],
    complete: false,
    issues: ["پاسخ مرجع در این اجرا خوانده نشد؛ بازبینی انسانی لازم است."],
  };
}

/** Two pages that look like a scan: the messages carry images and no document, so it says so. */
function visionAnswer(images) {
  return {
    questions: [],
    warnings: [
      `مسیر بینایی: ${images} تصویر رسید و این سرور جایگزین عمداً هیچ سؤالی از آن‌ها نمی‌سازد؛ اجرای واقعی به مدل بینایی نیاز دارد.`,
    ],
    expectedQuestionCount: 0,
  };
}

/** A deterministic key-only reply for the integration test; it deliberately does not inspect pixels. */
function fixedAnswerKey(prompt, images) {
  const marker = "نقشهٔ سؤال‌های موجود؛ عمداً بدون صورت و پاسخ قبلی:\n";
  const at = prompt.indexOf(marker);
  if (at < 0) return { answers: [], warnings: ["نقشهٔ سؤال در درخواست آزمایشی پیدا نشد؛ کلیدی ساخته نشد."] };
  const start = at + marker.length;
  const end = prompt.indexOf("\n\n", start);
  let questions = [];
  try {
    questions = JSON.parse(prompt.slice(start, end < 0 ? undefined : end));
  } catch {
    return { answers: [], warnings: ["نقشهٔ سؤال آزمایشی خوانده نشد؛ کلیدی ساخته نشد."] };
  }
  return {
    answers: questions.map((question) => ({
      questionNumber: question.number,
      answer: question.type === "true_false" ? "درست" : "پاسخ کلید نمونهٔ ثابت",
      selectedOptions: ["multiple_choice", "multiple_response"].includes(question.type) ? [1] : [],
      complete: true,
      issues: [],
    })),
    warnings: [`سرور جایگزین ${images} تصویر کلید را دریافت کرد، اما تصویر را نمی‌خواند؛ فقط پاسخ ثابت آزمایشی برگرداند.`],
  };
}

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "import-standin" }));
      return;
    }
    let payload = {};
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      /* not json: answer an empty draft rather than crash, so the product's own error path is what speaks */
    }
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    let prompt = "";
    let images = 0;
    for (const message of messages) {
      if (typeof message.content === "string") {
        prompt += `${message.content}\n`;
        continue;
      }
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part?.type === "text") prompt += `${part.text}\n`;
        if (part?.type === "image_url") images += 1;
      }
    }

    const pageMarker = /— صفحهٔ (\d+) —/g;
    const hasDocument = pageMarker.test(prompt);
    const isAnswerKeyOnly = prompt.includes("نقشهٔ سؤال‌های موجود؛ عمداً بدون صورت و پاسخ قبلی:");
    let result;
    if (isAnswerKeyOnly) {
      result = fixedAnswerKey(prompt, images);
    } else if (hasDocument) {
      const rows = rowsFromDocument(prompt);
      result = {
        questions: rows.map(questionFrom),
        warnings: [`این پیش‌نویس از متن خودِ PDF ساخته شد: ${rows.length} سؤال، بدون ارسال هیچ تصویری.`],
        expectedQuestionCount: rows.length,
      };
    } else {
      result = visionAnswer(images);
    }

    const returnedRows = isAnswerKeyOnly ? result.answers.length : result.questions.length;
    if (LOG) {
      require("node:fs").appendFileSync(
        LOG,
        `${JSON.stringify({ at: new Date().toISOString(), mode: isAnswerKeyOnly ? "answer-key-only" : "questions-and-key", images, document: hasDocument, returnedRows })}\n`,
      );
    }
    console.log(
      isAnswerKeyOnly
        ? `import-standin: answer-key-only, ${images} image(s) → ${returnedRows} fixed answer(s); no image reading`
        : hasDocument
          ? `import-standin: text layer, ${images} image(s) → ${returnedRows} question(s)`
          : `import-standin: no document, ${images} image(s) → refusing to invent questions`,
    );

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "standin-import",
      model: "import-standin",
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(result) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
  });
});

server.listen(PORT, HOST, () => {
  console.log(`import-standin listening on http://${HOST}:${PORT}`);
});
