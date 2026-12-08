#!/usr/bin/env node
/**
 * A local stand-in for the grading model.
 *
 * It speaks the same Chat Completions shape the real provider speaks, and answers with a grading
 * result in the shape the platform's own normaliser validates. It is not a model and does not read
 * handwriting: given the student's pages and the prompt's rubric, it returns a fixed, plausible
 * result — a score per question, a short transcript, one flag — so the rest of the pipeline can be
 * exercised end to end.
 *
 * What it is for: answering "does the platform work?" separately from "is the vendor reachable and
 * is the key valid?". Those are different questions with different fixes, and until they are
 * separated, a vendor outage looks like a broken product.
 *
 *   node tools/grade-standin.cjs                       # listens on 127.0.0.1:4870
 *   NOMREH_GRADE_STANDIN=http://127.0.0.1:4870 npm run dev
 *
 * It is refused unless it runs on the same machine as the app: the route only accepts a plain-HTTP
 * base URL on 127.0.0.1 / localhost, so this cannot become a hidden detour in production.
 */
const http = require("node:http");

const PORT = Number(process.env.STANDIN_PORT || 4870);
const HOST = process.env.STANDIN_HOST || "127.0.0.1";
const LOG = process.env.STANDIN_LOG || "";
/* Optional: reply with only the first n questions, cut mid-JSON, to exercise the truncation path. */
const TRUNCATE_AFTER = Number(process.env.STANDIN_TRUNCATE_AFTER || 0);
/* Optional: how long this "model" takes to answer. A real vision model on a page takes seconds, and
 * the deadline planner and the browser's polling both need to be tested against a slow one. */
const DELAY_MS = Number(process.env.STANDIN_DELAY_MS || 0);

/* One plausible answer per exam, generated from the prompt so the numbers are stable but not
 * identical every time: the same submission always gets the same score, which is what a test
 * asserts against. */
/*
 * The exam arrives inside the prompt as JSON (`آزمون و بارم:`), so the stand-in reads it from
 * there. That matters: the result has to name the questions the exam actually has, with their real
 * ids and their real maximums — a fixed four-question answer is rejected by the normaliser against
 * a six-question exam, and the test would then be measuring the stand-in, not the product.
 */
function parseExam(prompt) {
  const at = prompt.indexOf("آزمون و بارم:");
  if (at === -1) return null;
  const start = prompt.indexOf("{", at);
  if (start === -1) return null;
  /* Balanced-brace scan: the prompt continues after the JSON, so a plain lastIndexOf would overrun. */
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < prompt.length; i += 1) {
    const ch = prompt[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(prompt.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/*
 * Criteria that add up.
 *
 * The platform flags `rubric_mismatch` when the criteria do not sum to the question score, and it
 * is right to: that flag exists because a model once returned both numbers independently. The
 * stand-in therefore distributes the score across the rubric instead of inventing a second number,
 * so a run of this tool exercises the product's checks rather than tripping them on purpose.
 */
function criteriaFor(question, earned, max) {
  const rubric = Array.isArray(question.rubric) && question.rubric.length ? question.rubric : [{ id: `${question.id || "q"}-c1`, label: "درستی", points: max }];
  const totalPoints = rubric.reduce((sum, criterion) => sum + (Number(criterion.points) || 0), 0) || 1;
  let left = earned;
  return rubric.map((criterion, index) => {
    const points = Number(criterion.points) || 0;
    const share = index === rubric.length - 1 ? left : Math.round(((earned * points) / totalPoints) * 2) / 2;
    const score = Math.max(0, Math.min(points, Math.min(share, left)));
    left = Math.round((left - score) * 100) / 100;
    return {
      criterionId: criterion.id || `criterion-${index + 1}`,
      score,
      maxScore: points,
      note: score > 0 ? "شاهد در برگه دیده شد." : "شاهد کافی در برگه دیده نشد.",
    };
  });
}

/* A reading review asks for a different answer: `{ fixes: [...] }`. An empty list is the honest
 * stand-in answer — this is not a vocabulary engine — and it exercises the review path without
 * inventing corrections to a student's handwriting. */
function isReview(prompt) {
  return /"fixes"|ویراستار خوانش/.test(prompt);
}

function buildResult(prompt, images, exam) {
  const listed = exam && Array.isArray(exam.questions) ? exam.questions : [];
  const questionCount = Math.max(1, Math.min(12, listed.length || 4));
  const questions = Array.from({ length: questionCount }, (_, index) => {
    const source = listed[index] || {};
    const max = Number(source.maxScore) > 0 ? Number(source.maxScore) : index % 3 === 0 ? 2 : 1;
    /* A deterministic spread: full marks, one mark short, half marks. Never all-or-nothing, because
     * a sheet of zeroes teaches the reviewer nothing about the pipeline. */
    const earned = index % 3 === 0 ? max : index % 3 === 1 ? Math.max(0, max - 1) : Math.round((max / 2) * 2) / 2;
    return {
      questionId: source.id || `q${index + 1}`,
      transcript: `پاسخ دانش‌آموز به سؤال ${index + 1} — خوانش آزمایشی`,
      extractedAnswer: `پاسخ ${index + 1}`,
      score: earned,
      maxScore: max,
      confidence: 0.91,
      needsReview: false,
      rationale: `سؤال ${index + 1}: پاسخ با بارم سنجیده شد؛ این نتیجه از مدل جایگزین محلی است و فقط مسیر تولید را می‌آزماید.`,
      evidence: { page: 1, excerpt: `بخشی از پاسخ سؤال ${index + 1}` },
      criteria: criteriaFor(source, earned, max),
      flags: [],
    };
  });
  const total = questions.reduce((sum, question) => sum + question.score, 0);
  const max = questions.reduce((sum, question) => sum + question.maxScore, 0);
  return {
    detectedStudentName: "دانش‌آموز نمونه",
    detectedStudentCode: "۹۱۲۰",
    detectedClassName: "گروه الف",
    identityConfidence: 0.8,
    summary: `خوانش آزمایشی: ${questions.length} سؤال، ${total} از ${max}. این نتیجه از مدل جایگزین محلی آمده و برای آزمون مسیر تولید است، نه برای نمره‌دهی واقعی.`,
    strengths: ["پاسخ‌ها خوانا بودند"],
    improvements: ["در سؤال‌های تشریحی، دلیل کوتاه اضافه شود"],
    overallConfidence: 0.9,
    questions,
    flags: images > 0 ? [] : [{ id: "flag_standin", type: "ambiguous", severity: "warning", message: "برگه‌ای به مدل جایگزین نرسید." }],
  };
}

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => setTimeout(() => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "standin", model: "nomreh-standin" }));
      return;
    }
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      /* not json */
    }
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    let prompt = "";
    let images = 0;
    /* The product sends its rubric as `response_format.json_schema`; read the question count from
     * there, so the answer has one result per question instead of a guessed number. */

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

    /* The prompt is a system message; the pages arrive as separate user messages. */
    let result = isReview(prompt) ? { fixes: [] } : buildResult(prompt, images, parseExam(prompt));
    if (LOG) {
      require("node:fs").appendFileSync(
        LOG,
        `${JSON.stringify({ at: new Date().toISOString(), images, questions: result.questions.length, total: result.questions.reduce((sum, q) => sum + q.score, 0) })}\n`,
      );
    }
    console.log(
      result.questions
        ? `standin: ${images} image(s) → ${result.questions.length} question(s), ${result.questions.reduce((s, q) => s + q.score, 0)}/${result.questions.reduce((s, q) => s + q.maxScore, 0)}`
        : `standin: review pass → 0 fixes`,
    );

    /* Cutting the answer on purpose.
     *
     * This is the small-output failure the pipeline has to survive, and it is not reproducible with a
     * stand-in that always answers in full: `STANDIN_TRUNCATE_AFTER=n` returns the first n questions
     * and stops mid-JSON, exactly as a model does when its max_tokens runs out. The product's own
     * salvage and continuation path then does the recovering, which is what is being tested. */
    let content = JSON.stringify(result);
    const cutAfter = TRUNCATE_AFTER;
    if (cutAfter > 0 && Array.isArray(result.questions) && result.questions.length > cutAfter) {
      const marker = '{"questionId"';
      const parts = content.split(marker);
      content = `${parts.slice(0, cutAfter + 1).join(marker)}${marker}"__cut":"`;
      console.log(`standin: answer cut after ${cutAfter} question(s) on purpose`);
    }

    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: `standin_${Date.now()}`,
        model: "nomreh-standin",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: cutAfter > 0 ? "length" : "stop" }],
        usage: { prompt_tokens: 1200 + images * 800, completion_tokens: 400, total_tokens: 1600 + images * 800 },
      }),
    );
  }, Math.max(0, DELAY_MS)));
});

server.listen(PORT, HOST, () => {
  console.log(`grade stand-in on http://${HOST}:${PORT}`);
  console.log(`point the app at it:  NOMREH_GRADE_STANDIN=http://${HOST}:${PORT}`);
});
