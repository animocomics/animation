#!/usr/bin/env node
"use strict";

/*
 * Local, deterministic model substitute used only by the visual grading E2E test.
 * It accepts the real provider request shape, records image receipt, returns the answer-key fixture
 * for import, and identifies each grading sheet by the SHA-256 of its PNG bytes. It does NOT perform
 * OCR or claim that a model read the image.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const FIXTURE_DIR = path.join(__dirname, "fixtures");
const SCENARIO = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8"));
const PORT = Number(process.env.STANDIN_PORT || 4872);
const HOST = "127.0.0.1";
const LOG = process.env.STANDIN_LOG || "";

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

const studentByImageHash = new Map(
  SCENARIO.students.map((student) => [
    sha256(fs.readFileSync(path.join(FIXTURE_DIR, student.file))),
    student,
  ]),
);

function unpackImage(value) {
  const dataUrl = typeof value === "string" ? value : value?.url;
  if (typeof dataUrl !== "string") return null;
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/s.exec(dataUrl);
  if (!match) return null;
  const data = Buffer.from(match[2], "base64");
  return { type: match[1], data, sha256: sha256(data) };
}

function readMessages(messages) {
  let prompt = "";
  const images = [];
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === "string") {
      prompt += `${content}\n`;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") prompt += `${part.text}\n`;
      if (part?.type === "image_url") {
        const image = unpackImage(part.image_url);
        if (image) images.push(image);
      }
    }
  }
  return { prompt, images };
}

function parseJsonAfter(prompt, marker) {
  const at = prompt.indexOf(marker);
  if (at < 0) return null;
  const start = prompt.indexOf("{", at + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < prompt.length; index += 1) {
    const char = prompt[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(prompt.slice(start, index + 1)); }
        catch { return null; }
      }
    }
  }
  return null;
}

function response(payload, status = 200) {
  return { status, body: payload };
}

function questionImport(images) {
  if (!images.length) return response({ error: "The question/key PNG did not reach the local test model." }, 422);
  return response({
    expectedQuestionCount: SCENARIO.questions.length,
    questions: SCENARIO.questions.map((question) => ({
      number: question.number,
      type: question.type,
      prompt: question.prompt,
      maxScore: question.maxScore,
      answer: question.answer,
      options: question.options,
      acceptedAnswers: question.acceptedAnswers,
      rubric: question.rubric,
      complete: true,
      issues: [],
    })),
    warnings: ["آزمون بصری: پاسخ ثابت fixture برگشت؛ OCR یا ارزیابی واقعی تصویر انجام نشد."],
  });
}

function parseExam(prompt) {
  return parseJsonAfter(prompt, "آزمون و بارم:");
}

function grade(prompt, images) {
  const image = images.find((item) => studentByImageHash.has(item.sha256));
  if (!image) return response({ error: "No registered student answer-sheet image reached the test model." }, 422);
  const student = studentByImageHash.get(image.sha256);
  const exam = parseExam(prompt);
  if (!exam || !Array.isArray(exam.questions) || !exam.questions.length) {
    return response({ error: "The grading prompt did not contain a parseable exam." }, 422);
  }

  const answersByNumber = new Map(SCENARIO.questions.map((question, index) => [question.number, student.answers[index]]));
  const answerKeyByNumber = new Map(SCENARIO.questions.map((question) => [question.number, question.answer]));
  const questions = exam.questions.map((question) => {
    const extractedAnswer = answersByNumber.get(question.number);
    const correctAnswer = answerKeyByNumber.get(question.number);
    if (typeof extractedAnswer !== "string" || typeof correctAnswer !== "string") {
      throw new Error(`Fixture is missing question ${question.number} for ${student.code}.`);
    }
    // Deliberately invert the model's raw score. The platform's own objective-key normalizer
    // must correct both false-zero and false-full-mark outputs from the extracted answer.
    const rawScore = extractedAnswer === correctAnswer ? 0 : Number(question.maxScore);
    const criteria = (Array.isArray(question.rubric) ? question.rubric : []).map((criterion) => ({
      criterionId: criterion.id,
      score: rawScore,
      maxScore: criterion.points,
      note: "آزمون قرارداد؛ امتیاز خام عمداً وارونه است.",
    }));
    return {
      questionId: question.id,
      transcript: `گزینهٔ علامت‌خورده: ${extractedAnswer}`,
      extractedAnswer,
      score: rawScore,
      maxScore: Number(question.maxScore),
      confidence: 0.98,
      needsReview: false,
      rationale: "پاسخ fixture برای آزمون مسیر؛ نتیجهٔ مدل واقعی نیست.",
      evidence: { fileIndex: 1, page: null, excerpt: extractedAnswer },
      criteria,
      flags: [],
    };
  });

  const result = {
    detectedStudentName: student.name,
    detectedStudentCode: student.code,
    detectedClassName: SCENARIO.className,
    detectedSchoolName: "دبیرستان نمونه",
    detectedTeacherName: "معلم آزمون",
    detectedExamTitle: SCENARIO.title,
    detectedSubject: SCENARIO.subject,
    detectedExamDate: SCENARIO.examDate,
    identityConfidence: 0.99,
    summary: "نتیجهٔ ثابت آزمون یکپارچه؛ OCR واقعی اجرا نشده است.",
    strengths: ["برگه به مسیر تصحیح رسید"],
    improvements: [],
    overallConfidence: 0.98,
    questions,
    flags: [],
  };
  const expected = student.answers.map((answer, index) => answer === SCENARIO.questions[index].answer ? SCENARIO.questions[index].maxScore : 0);
  return response({
    __log: { studentCode: student.code, expectedScores: expected, deliberatelyWrongRawScores: questions.map((question) => question.score) },
    result,
  });
}

function openAiReply(result) {
  return {
    id: `visual-standin-${Date.now()}`,
    model: "nomreh-visual-fixture",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(result) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 123, completion_tokens: 87, total_tokens: 210 },
  };
}

function appendLog(entry) {
  if (!LOG) return;
  fs.appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

const server = http.createServer((request, res) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    if (request.method === "GET") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ status: "visual-grading-standin" }));
      return;
    }
    if (request.method !== "POST" || new URL(request.url || "/", `http://${HOST}:${PORT}`).pathname !== "/chat/completions") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid JSON" }));
      return;
    }
    const { prompt, images } = readMessages(Array.isArray(payload.messages) ? payload.messages : []);
    let outcome;
    try {
      if (prompt.includes("آزمون و بارم:")) {
        outcome = grade(prompt, images);
        const metadata = outcome.body?.__log || {};
        const { __log: _discard, result, ...body } = outcome.body || {};
        outcome = { ...outcome, body: result || body };
        appendLog({ mode: "grading", imageCount: images.length, imageSha256: images[0]?.sha256?.slice(0, 16) || "", ...metadata });
      } else if (prompt.includes("همهٔ صفحه‌های پیوست، یک سند آزمون هستند.")) {
        outcome = questionImport(images);
        const sourceFilename = (prompt.match(/فایل\s*(?:1|۱):\s*([^\n]+)/) || [])[1] || "";
        appendLog({ mode: "question-import", imageCount: images.length, sourceFilename, accepted: outcome.status === 200 });
      } else if (prompt.includes("ویراستار خوانش") || /\"fixes\"/.test(prompt)) {
        outcome = response({ fixes: [] });
        appendLog({ mode: "reading-review", imageCount: images.length, fixes: 0 });
      } else {
        outcome = response({ error: "The visual test stand-in received an unknown prompt type." }, 422);
        appendLog({ mode: "unknown", imageCount: images.length, promptMarker: prompt.slice(0, 80) });
      }
    } catch (error) {
      outcome = response({ error: error instanceof Error ? error.message : String(error) }, 500);
      appendLog({ mode: "standin-error", imageCount: images.length, promptMarker: prompt.slice(0, 160), message: error instanceof Error ? error.message : String(error) });
    }

    res.writeHead(outcome.status, { "content-type": "application/json" });
    res.end(outcome.status === 200 ? JSON.stringify(openAiReply(outcome.body)) : JSON.stringify(outcome.body));
  });
});

server.listen(PORT, HOST, () => {
  console.log(`visual grading stand-in listening on http://${HOST}:${PORT}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
