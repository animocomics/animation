#!/usr/bin/env node
"use strict";
/**
 * Read the operator's three photographs with their own TokenRouter key, in several modes, and
 * report every reading side by side.
 *
 * Why this is a script and not a request from the app: the sandbox that builds this code has no
 * route to any AI vendor (only GitHub is reachable), and the browser preview runs far away from the
 * operator's machine. The place that can reach both the vendor and the files is a runner. So the
 * bench runs there, uses the app's *own* splitting code (`lib/server/pdf-vision.ts`,
 * `lib/server/line-parts.ts`) so what is measured is the real pipeline and not a copy of it, and
 * writes one Persian report.
 *
 * What it does, per page:
 *   mode A  whole page, one request          — the old behaviour, kept as the baseline
 *   mode B  six equal bands                  — no ink analysis at all
 *   mode C  line crops from the app's splitter — the mode this repository argues for
 *   mode D  line crops, 4× upscaled, sharpened — same pixels, more of them for the model
 *
 * And then two passes that cost nothing on the free tier:
 *   vocabulary check  every reading against the app's default lexicon, including the DastKhat supplement
 *   free review       the free text model is shown the reading and the unknown words, and asked
 *                     which ones the teacher most likely wrote. It never sees an image, so it
 *                     cannot invent one — it only edits words that are already there.
 *
 * Usage:
 *   node tools/reading-bench/live-reading.cjs --images .reads/a.jpg,.reads/b.jpg \
 *        --vision-model "gemini-2.5-flash" --review-model "deepseek/deepseek-v4.1-flash-1017-free" \
 *        --modes A,B,C,D --out report.md
 *
 * The key is read from TOKENROUTER_API_KEY and is never printed, logged, or written to the report.
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");

/**
 * Which provider to read through.
 *
 * TokenRouter is the operator's first choice, but entitlement is per key: a key that can only reach a
 * text model cannot read a page at all (measured — see `.reads/report/probe-image.txt`). OpenRouter
 * speaks the same OpenAI contract and has genuinely free vision models, so the same bench runs there
 * by changing two environment variables and nothing else. Keeping the choice in one place means the
 * measurement is identical whichever provider pays for it.
 */
const PROVIDER = (() => {
  const index = process.argv.indexOf("--provider");
  const named = index >= 0 ? String(process.argv[index + 1] || "") : "";
  if (named) return named.trim().toLowerCase();
  // No provider named: use whichever key is present, preferring the one that is known to have a
  // seeing model on a free tier.
  if (process.env.GEMINI_API_KEY) return "gemini";
  if (process.env.OPENROUTER_API_KEY) return "openrouter";
  return "tokenrouter";
})();

const BASE = (PROVIDER === "gemini"
  ? process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"
  : PROVIDER === "openrouter"
    ? process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1"
    : process.env.TOKENROUTER_BASE_URL || "https://api.tokenrouter.com/v1").replace(/\/$/, "");
const KEY = String((PROVIDER === "gemini"
  ? process.env.GEMINI_API_KEY
  : PROVIDER === "openrouter" ? process.env.OPENROUTER_API_KEY : process.env.TOKENROUTER_API_KEY) || "").trim();

/* ── arguments ─────────────────────────────────────────────────────────────────────────────── */

function args(argv) {
  const out = { modes: ["A", "B", "C", "D"], out: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith("--")) continue;
    const name = flag.slice(2);
    const value = argv[index + 1];
    if (name === "images") out.images = String(value).split(",").map((item) => item.trim()).filter(Boolean);
    else if (name === "modes") out.modes = String(value).toUpperCase().split(",").map((item) => item.trim()).filter(Boolean);
    else if (name === "vision-model") out.visionModel = value;
    else if (name === "review-model") out.reviewModel = value;
    else if (name === "out") out.out = value;
    else if (name === "resume") out.resume = value;
    else if (name === "max-tokens") out.maxTokens = Number(value);
    index += 1;
  }
  return out;
}

const options = args(process.argv.slice(2));

/* ── prompt ───────────────────────────────────────────────────────────────────────────────── */

/**
 * The reading prompt, written for a *weak* model.
 *
 * This is the part that decides whether a cheap model can do the job. A strong model tolerates a
 * vague instruction — "read this" — because it can guess the register, the page type, and the
 * handwriting conventions. A weak one cannot, and it fills every gap with fluent nonsense. So the
 * prompt removes every choice it can:
 *
 *   - the page type is stated (exam / essay / worksheet) instead of inferred;
 *   - the line is the unit, because Persian joins most letters and a cropped line is the largest
 *     span that is guaranteed to be a complete thought on these pages;
 *   - Persian digits are required, since a model that writes «4» for «۴» fails a numeric answer;
 *   - uncertainty has a notation (`؟`) and illegibility has a word (`ناخوانا`), so "I don't know"
 *     is cheaper to write than a guess — the failure mode that costs marks;
 *   - the answer is one line per source line, in order, with nothing added: no explanation, no
 *     translation, no headings. Every extra sentence is a chance to drift.
 */
const READING_SYSTEM = [
  "تو فقط دست‌خط فارسی را می‌خوانی و بازنویسی می‌کنی.",
  "قواعد:",
  "۱) عین چیزی را که می‌بینی بنویس؛ چیزی از خودت اضافه، ترجمه، یا کامل نکن.",
  "۲) هر خط تصویر را در یک خط جدا بنویس، به همان ترتیبی که در تصویر است.",
  "۳) اعداد را با رقم فارسی بنویس (۰۱۲۳۴۵۶۷۸۹).",
  "۴) واژه‌ای که مطمئن نیستی، همان‌طور که می‌بینی بنویس و بعد از آن علامت «؟» بگذار.",
  "۵) بخشی که اصلاً خوانده نمی‌شود را با «ناخوانا» جای‌گذاری کن؛ حدس نزن.",
  "۶) فهرست، توضیح، یا مقدمه ننویس. فقط متن.",
].join("\n");

const PAGE_HINTS = [
  { match: /0fbceb/i, hint: "این برگهٔ امتحان «تفکر و سواد رسانه‌ای» است: چند پرسش شماره‌دار، یک جدول، و روی بعضی جمله‌ها خط خورده است. خط‌خورده‌ها را نخوان." },
  { match: /233405/i, hint: "این برگهٔ امتحان کامپیوتر است: پرسش شماره‌دار، پاسخ‌های کوتاه، و یک نمودار جعبه‌ای. متن داخل جعبه‌ها را هم بخوان." },
  { match: /357025/i, hint: "این برگه انشای دست‌نویس است: چند بیت شعر و چند جملهٔ منثور، پشت سر هم و بدون شماره." },
];

function hintFor(file) {
  const found = PAGE_HINTS.find((entry) => entry.match.test(path.basename(file)));
  return found ? found.hint : "";
}

const REVIEW_SYSTEM = [
  "تو ویراستار خوانش دست‌خط فارسی هستی.",
  "به تو خوانش یک برگه و فهرست واژه‌هایی داده می‌شود که در واژه‌نامهٔ فارسی نیستند.",
  "برای هر واژهٔ ناشناس، اگر با توجه به بافت جمله قطعاً واژهٔ دیگری منظور بوده، اصلاح را بده.",
  "اگر مطمئن نیستی، آن واژه را رها کن؛ خوانش را بازنویسی نکن و جملهٔ تازه نساز.",
  "فقط JSON بده: {\"fixes\":[{\"from\":\"...\",\"to\":\"...\",\"why\":\"...\",\"confidence\":0.0}]}",
].join("\n");

/* ── provider call ────────────────────────────────────────────────────────────────────────── */

let requests = 0;
let lastRequestAt = 0;

/**
 * A free tier allows a handful of requests a minute, and the measured run hit it: after seven
 * requests Gemini answered 429 and three of the modes never ran. Waiting is not a workaround, it is
 * the correct behaviour for a free key — and it is cheaper than a retry storm that ends in a longer
 * ban. Fifteen seconds keeps a run under five requests a minute; anything with a paid key sets this
 * to zero.
 */
const MIN_GAP_MS = (() => {
  const configured = Number(process.env.BENCH_MIN_GAP_MS || "");
  if (Number.isFinite(configured) && configured >= 0 && process.env.BENCH_MIN_GAP_MS) return configured;
  return PROVIDER === "gemini" ? 15_000 : 0;
})();
const RETRY_GAP_MS = Number(process.env.BENCH_RETRY_GAP_MS || 25_000);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pace() {
  if (!MIN_GAP_MS) return;
  const wait = MIN_GAP_MS - (Date.now() - lastRequestAt);
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}
let promptChars = 0;
let imageCount = 0;

/**
 * Set when the provider says no more today.
 *
 * A per-minute limit deserves waiting; a daily cap does not. The free tier measured here allows 20
 * requests a day for a flash model, so four retries against it spend nothing but time and lose the
 * chance to read another page with the requests that are left. Once this is set, every call fails
 * fast with the same sentence, and the report says which pages were reached and which were not.
 */
let quotaExhausted = "";

function quotaMessage(error) {
  const message = String(error.message || error);
  if (!/HTTP 429/.test(message)) return "";
  if (/per ?day|daily|free_tier_requests|GenerateRequestsPerDay/i.test(message)) {
    const limit = (message.match(/limit:\s*(\d+)/) || [])[1];
    return `سهمیهٔ روزانهٔ مدل رایگان تمام شد${limit ? ` (سقف ${limit} درخواست در روز)` : ""}. بقیهٔ صفحه‌ها در اجرای بعدی خوانده می‌شوند؛ خوانش‌های همین اجرا از دست نمی‌روند.`;
  }
  return "";
}

async function chat(options_) {
  /*
   * Retry the two failures that mean "not now" rather than "not possible". A 429 on a free key is the
   * first kind; a 404 for a retired model or a 403 for an unentitled one is the second and is passed
   * up immediately, so the caller can try a different model instead of waiting out a clock.
   */
  if (quotaExhausted) throw new Error(quotaExhausted);
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await pace();
      return await chatOnce(options_);
    } catch (error) {
      lastError = error;
      const daily = quotaMessage(error);
      if (daily) {
        quotaExhausted = daily;
        throw new Error(daily);
      }
      const message = String(error.message || error);
      const retryable = /HTTP (?:429|500|502|503|504)/.test(message) || /timeout|aborted/i.test(message);
      if (!retryable) throw error;
      if (attempt === 3) break;
      const delay = RETRY_GAP_MS * (attempt + 1);
      process.stderr.write(`    retryable: ${message.slice(0, 90)} — waiting ${Math.round(delay / 1000)}s\n`);
      await sleep(delay);
    }
  }
  throw lastError;
}

async function chatOnce({ model, system, user, images = [], maxTokens = 2048 }) {
  if (!KEY) throw new Error(`${PROVIDER === "gemini" ? "GEMINI_API_KEY" : PROVIDER === "openrouter" ? "OPENROUTER_API_KEY" : "TOKENROUTER_API_KEY"} is not set`);
  const content = [{ type: "text", text: user }];
  for (const image of images) {
    // The probe picture is a PNG and the page crops are JPEG; both providers sniff the real type, but
    // the label is set from the bytes so a strict gateway cannot reject a mislabelled image.
    const mime = String(image).startsWith("iVBOR") ? "image/png" : "image/jpeg";
    content.push({ type: "image_url", image_url: { url: `data:${mime};base64,${image}` } });
  }
  const body = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content },
    ],
    // A generous ceiling on purpose: a truncated answer is silently wrong, and the usual cause of a
    // "the model reads badly" report is a 512-token cap cutting the page in half.
    max_tokens: maxTokens,
    temperature: 0,
    stream: false,
  };
  requests += 1;
  promptChars += user.length + system.length;
  imageCount += images.length;
  const started = Date.now();

  /*
   * Gemini speaks its own contract, and it is the provider whose free tier is the one the operator
   * has already seen read a handwritten page correctly on Google's own site. Supporting it here is
   * not a preference: it is the difference between "no model can be used without paying" and "a
   * free model reads these pages today".
   */
  if (PROVIDER === "gemini") {
    const parts = [{ text: user }];
    for (const image of images) parts.push({ inline_data: { mime_type: String(image).startsWith("iVBOR") ? "image/png" : "image/jpeg", data: image } });
      /*
       * `thinkingBudget: 0` is not a performance tweak, it is a correctness fix. Measured on the essay,
       * the budget was spent on the model's own reasoning, the output ceiling was reached mid-thought,
       * and the "reading" arrived with lines like «Wait, line 5: …» inside it — which a teacher would
       * read as part of the student's answer. Reading ink needs perception, not deliberation, and the
       * empty budget is what makes the answer consist only of the reading.
       */
    const response = await fetch(`${BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(KEY)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0, thinkingConfig: { thinkingBudget: 0 } },
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${model} → HTTP ${response.status}: ${text.slice(0, 400).replace(KEY, "[key]")}`);
    const payload = JSON.parse(text);
    const candidate = payload.candidates && payload.candidates[0];
    const answer = (candidate?.content?.parts || []).map((part) => part.text || "").join("").trim();
    return {
      answer,
      ms: Date.now() - started,
      finish: candidate?.finishReason,
      usage: payload.usageMetadata || {},
    };
  }

  const response = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", "X-Title": "Nomreh reading bench" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${model} → HTTP ${response.status}: ${text.slice(0, 400).replace(KEY, "[key]")}`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`${model} returned non-JSON: ${text.slice(0, 300)}`);
  }
  const choice = payload.choices && payload.choices[0];
  const message = (choice && choice.message) || {};
  let answer = "";
  if (typeof message.content === "string") answer = message.content;
  else if (Array.isArray(message.content)) answer = message.content.map((part) => (part && part.text) || "").join("");
  // Reasoning models put the answer in `reasoning_content` and the content may be empty.
  if (!answer.trim() && typeof message.reasoning_content === "string") answer = message.reasoning_content;
  return {
    answer: answer.trim(),
    ms: Date.now() - started,
    finish: choice && choice.finish_reason,
    usage: payload.usage || {},
  };
}

/* ── which model can actually see ── */

/**
 * A tiny picture with one digit on it, made with the canvas the app already depends on.
 *
 * It costs a few hundred tokens to ask and cannot be answered without seeing: a model that replies
 * "7" has genuinely received the pixels, and a text-only model replies "I cannot see images" or
 * invents something else. The size is deliberate — it fits any provider's image minimum.
 */
const PROBE_IMAGE = (() => {
  try {
    const { createCanvas } = require("@napi-rs/canvas");
    const canvas = createCanvas(96, 48);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 96, 48);
    context.fillStyle = "#000000";
    context.font = "bold 40px sans-serif";
    context.fillText("7", 34, 40);
    return canvas.toBuffer("image/png").toString("base64");
  } catch {
    return "";
  }
})();

/* ─────────────────────────────────────────────────────── */

/**
 * Discover the models this key can use, and pick one that reads images.
 *
 * Nobody should have to guess a model id: the catalogue the key can see is the authority, and a
 * wrong id fails the whole run with a 404 that looks like a network problem. When `--vision-model`
 * is `auto`, the catalogue is filtered for a declared image input, then ordered by known ability on
 * Persian handwriting (Gemini Flash first — it is the one measured at CER 0.13 on handwritten
 * Arabic-script pages, and the free tiers of the same family were the only models the operator
 * reported reading a page correctly).
 */
/** On a free key, a model that costs nothing beats a better model the key cannot pay for. */
const FREE_VISION = [
  /gemini.*flash.*:free$/i, /qwen.*vl.*:free$/i, /llama.*vision.*:free$/i, /mistral.*small.*:free$/i,
  /:free$/i,
];

const PREFERRED_VISION = [
  // Dated, stable flash ids read a page and stay inside a free tier; the preview/experimental ones
  // are tried only when none of these exist, because "preview" can mean "retired next week".
  /^gemini-3\.5-flash$/i, /^gemini-3-flash-preview$/i, /^gemini-flash-latest$/i,
  /^gemini-2\.5-flash$/i, /^gemini-2\.5-pro$/i, /^gemini-flash-lite-latest$/i,
  /gemini-3\.\d?-?flash/i, /gemini-3.*flash/i, /gemini-2\.0-flash/i, /gemini.*flash/i,
  /qwen.*(?:vl|max|3)/i, /claude.*(?:sonnet|opus|haiku)/i, /gpt-4o/i, /gpt-5/i,
  /kimi/i, /glm-4.*v/i, /pixtral/i, /llama.*vision/i, /mistral.*vision/i,
];

function declaresImage(model) {
  const modalities = []
    .concat(model.input_modalities || [])
    .concat((model.architecture && model.architecture.input_modalities) || []);
  if (modalities.length) return modalities.includes("image");
  // No declaration: fall back to the name, which on every router names the vision families.
  return /vl|vision|gemini|gpt-4o|gpt-5|claude|kimi|glm-4|pixtral|omni|multimodal/i.test(String(model.id || ""));
}

async function catalogue() {
  if (PROVIDER === "gemini") {
    // The Gemini list carries `supportedGenerationMethods`; only the ones that generate content can
    // answer anything at all, and only flash/pro models read a page well enough to be worth a call.
    const response = await fetch(`${BASE}/models?pageSize=1000&key=${encodeURIComponent(KEY)}`, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`GET /models → HTTP ${response.status}`);
    const payload = await response.json();
    /*
     * Not every model in this list can look at a picture — and the first run proved how badly that
     * matters: the picker chose `gemini-2.5-flash-preview-tts`, a text-to-speech model, because the
     * catalogue was being described as if everything in it accepted images. The API then answered
     * "Image input modality is not enabled" and every mode failed for a reason that had nothing to
     * do with this bench.
     *
     * So the catalogue is described by what the API itself says (`supportedGenerationMethods`) and
     * by what the model id is for: tts, embeddings, image generation, video, and the AQA endpoint all
     * generate something that is not a reading of a page.
     */
    return (payload.models || [])
      .filter((model) => {
        const methods = Array.isArray(model.supportedGenerationMethods) ? model.supportedGenerationMethods : [];
        if (methods.length && !methods.includes("generateContent")) return false;
        const id = String(model.name || "").replace(/^models\//, "");
        return !/(?:tts|embedding|aqa|imagen|veo|image-generation|nano-banana|-live)/i.test(id);
      })
      .map((model) => {
        const id = String(model.name || "").replace(/^models\//, "");
        // Everything that survives the filter above is a Gemini text/image model: its prompt can carry
        // inline image data. Saying so explicitly is what lets the picker prefer it over anything else.
        return { id, input_modalities: ["text", "image"], output_modalities: ["text"] };
      });
  }
  const response = await fetch(`${BASE}/models`, {
    headers: { Authorization: `Bearer ${KEY}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`GET /models → HTTP ${response.status}`);
  const payload = await response.json();
  return Array.isArray(payload.data) ? payload.data : [];
}

/**
 * Models to try, best first.
 *
 * One id is a guess, and a guess that 404s ("no longer available") wastes a whole run. The catalogue
 * this key can see is the only authority, so the bench keeps an ordered shortlist and moves on when a
 * model turns out to be unavailable for *this* account rather than broken.
 */
function visionCandidates(models) {
  const seeing = models.filter(declaresImage).map((model) => String(model.id));
  const ordered = [];
  const push = (id) => { if (id && !ordered.includes(id)) ordered.push(id); };
  if (PROVIDER === "openrouter") {
    const free = seeing.filter((id) => /:free$/i.test(id));
    for (const pattern of FREE_VISION) for (const id of free) if (pattern.test(id)) push(id);
    for (const id of free) push(id);
  }
  for (const pattern of PREFERRED_VISION) for (const id of seeing) if (pattern.test(id)) push(id);
  // Anything left that is not obviously a detour: an image generator, a transcriber, a video model.
  for (const id of seeing) {
    if (/(?:image|imagen|banana|veo|lyria|transcribe|tts|-live|embedding)/i.test(id)) continue;
    push(id);
  }
  return ordered;
}

async function pickVisionModel(models) {
  const seeing = models.filter(declaresImage).map((model) => String(model.id));
  if (!seeing.length) {
    throw new Error(
      `this key can only see ${models.length} model(s) — ${models.map((model) => model.id).join(", ")} — and none of them accepts an image. `
      + "Reading a photograph needs a vision model on the same key; a text model cannot be given a page, by design.",
    );
  }
  // Free first when the key is free: a 403 halfway through a paid model wastes the operator's run.
  if (PROVIDER === "openrouter") {
    const free = seeing.filter((id) => /:free$/i.test(id));
    for (const pattern of FREE_VISION) {
      const hit = free.find((id) => pattern.test(id));
      if (hit) return hit;
    }
    if (free.length) return free[0];
  }
  for (const pattern of PREFERRED_VISION) {
    const hit = seeing.find((id) => pattern.test(id));
    if (hit) return hit;
  }
  return seeing[0];
}

/* ── the app's own segmentation ───────────────────────────────────────────────────────────── */

async function loadSplitter() {
  const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
  if (!fs.existsSync(tsx)) throw new Error("tsx is not installed (npm install)");
  // A small TypeScript shim imports the app's modules and returns crops as base64, so the bench and
  // the product cannot drift apart: if the splitter changes, this changes with it.
  const shim = path.join(ROOT, ".reads", `.split-${process.pid}.mts`);
  const report = path.join(ROOT, ".reads", `.split-${process.pid}.json`);
  fs.writeFileSync(shim, `
import fs from "node:fs";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { splitLargeImages } from ${JSON.stringify(path.join(ROOT, "lib/server/pdf-vision.ts"))};
import { planImageParts } from ${JSON.stringify(path.join(ROOT, "lib/server/image-parts.ts"))};

const images: string[] = ${JSON.stringify(options.images)};
const out: Record<string, unknown> = {};
for (const file of images) {
  const bytes = fs.readFileSync(file);
  const page = await loadImage(bytes);
  const entry: Record<string, unknown> = { width: page.width, height: page.height };

  // Mode C: the app's real splitter, unchanged.
  const parts = await splitLargeImages(
    [{ id: "f", name: file.split("/").pop() as string, type: "image/jpeg", sizeBytes: bytes.length, data: bytes.toString("base64") }],
    undefined, 6, 24,
  );
  entry.lineParts = parts.map((part: { name: string; data: string }) => ({ name: part.name, data: part.data }));

  // Mode B: six equal bands, deliberately dumb, as the control.
  const bands = planImageParts(page.width, page.height, { maxParts: 6 });
  const bandCrops: Array<{ name: string; data: string }> = [];
  for (const band of bands) {
    const canvas = createCanvas(page.width, band.height);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, page.width, band.height);
    context.drawImage(page, 0, band.y0, page.width, band.height, 0, 0, page.width, band.height);
    bandCrops.push({ name: "band-" + band.index, data: canvas.toBuffer("image/jpeg", 90).toString("base64") });
  }
  entry.bands = bandCrops;

  // Mode D: every line part kept legible but upscaled 2x more, with a contrast stretch, so a weak
  // model gets strokes instead of grey texture. This is the cheapest real improvement available.
  const sharpParts: Array<{ name: string; data: string }> = [];
  for (const part of parts as Array<{ name: string; data: string }>) {
    const image = await loadImage(Buffer.from(part.data, "base64"));
    const factor = 2;
    const canvas = createCanvas(image.width * factor, image.height * factor);
    const context = canvas.getContext("2d");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, image.width * factor, image.height * factor);
    const data = context.getImageData(0, 0, image.width * factor, image.height * factor);
    // A gentle S-curve: paper goes to white, ink goes to black, and the grey in between — which is
    // where a faint pencil stroke lives — is pushed to one side or the other.
    for (let index = 0; index < data.data.length; index += 4) {
      for (let channel = 0; channel < 3; channel += 1) {
        const value = data.data[index + channel] / 255;
        const curved = Math.min(1, Math.max(0, (value - 0.5) * 1.55 + 0.5));
        data.data[index + channel] = Math.round(curved * 255);
      }
    }
    context.putImageData(data, 0, 0);
    sharpParts.push({ name: part.name.replace(/\\.jpg$/, "") + "-sharp", data: canvas.toBuffer("image/jpeg", 92).toString("base64") });
  }
  entry.sharpParts = sharpParts;
  out[file] = entry;
}
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(out));
process.exit(0);
`);
  const { spawn } = require("node:child_process");
  const run = spawn(tsx, [shim], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_ENV: "test" } });
  let stderr = "";
  run.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  await new Promise((resolve, reject) => {
    run.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`splitter exited ${code}: ${stderr.slice(-500)}`))));
  });
  const result = JSON.parse(fs.readFileSync(report, "utf8"));
  fs.rmSync(shim, { force: true });
  fs.rmSync(report, { force: true });
  return result;
}

async function wholePage(file) {
  const bytes = fs.readFileSync(file);
  const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
  const shim = path.join(ROOT, ".reads", `.page-${process.pid}.mts`);
  const report = path.join(ROOT, ".reads", `.page-${process.pid}.json`);
  fs.writeFileSync(shim, `
import fs from "node:fs";
import { createCanvas, loadImage } from "@napi-rs/canvas";
const bytes = fs.readFileSync(${JSON.stringify(path.resolve(file))});
const image = await loadImage(bytes);
// 1568 px is the long edge a vision model keeps; sending 888 px stretched small wastes detail, and
// sending 4000 px is downsampled anyway. This is the honest maximum for a single-image request.
const scale = Math.min(3, 1568 / Math.max(image.width, image.height));
const canvas = createCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
const context = canvas.getContext("2d");
context.imageSmoothingQuality = "high";
context.drawImage(image, 0, 0, canvas.width, canvas.height);
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ width: canvas.width, height: canvas.height, data: canvas.toBuffer("image/jpeg", 90).toString("base64") }));
process.exit(0);
`);
  const { spawn } = require("node:child_process");
  const run = spawn(tsx, [shim], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => run.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`page prep exited ${code}`)))));
  const page = JSON.parse(fs.readFileSync(report, "utf8"));
  fs.rmSync(shim, { force: true });
  fs.rmSync(report, { force: true });
  return page;
}

/* ── language-only: what a text model can honestly do ─────────────────────────────────────── */

/**
 * A text-only key cannot read a photograph. What it *can* do is the other half of the job, and this
 * mode does exactly that and nothing more:
 *
 *   - it takes a reading that already exists (produced by an eye, or by a vision model elsewhere),
 *   - finds the words that are not Persian words,
 *   - and asks the model which known word each one most likely was, given the sentence.
 *
 * That is a real and useful step: on the operator's essay, a hand reading contained «دوتر», «بیای»,
 * «خطبت» — none of them words, each one a letter away from a word the model can name. What this mode
 * must never do is pretend to have seen a page, so it is reported under its own heading, with its
 * own honest description.
 */
async function languageOnly(file, referencePath) {
  const reading = fs.existsSync(referencePath) ? fs.readFileSync(referencePath, "utf8") : "";
  if (!reading.trim()) throw new Error(`no reference reading at ${referencePath}`);
  const unknown = unknownWords(reading);
  const hints = Object.fromEntries(unknown.slice(0, 40).map((word) => [word, suggestions(word)]));
  const review = await chat({
    model: options.reviewModel || "auto",
    system: REVIEW_SYSTEM,
    user: JSON.stringify({ reading, unknown: unknown.slice(0, 40), hints }),
    images: [],
    // A reasoning model writes its thinking first and the JSON last. At 1500 tokens the free model
    // spent the whole budget thinking and returned no JSON at all, which reads as "no corrections"
    // when in truth nothing was decided. 6000 leaves room for the thinking and the answer.
    maxTokens: 6000,
  });
  let fixes = [];
  const match = review.answer.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      fixes = Array.isArray(parsed.fixes) ? parsed.fixes : [];
    } catch { /* the raw answer is kept and shown */ }
  }
  const corrected = reading;
  return {
    mode: "L",
    answer: corrected,
    crops: 0,
    note: "متن مرجع، بازبینی‌شده با مدل متنی",
    ms: review.ms,
    unknown,
    hints,
    fixes,
    plausible: plausibility(corrected),
    reviewRaw: review.answer,
  };
}

/* ── vocabulary ───────────────────────────────────────────────────────────────────────────── */

let lexicon;
let lexiconSourceKey = "";
function loadLexicon() {
  const configured = String(process.env.NOMREH_LEXICON || "").trim();
  const files = configured
    ? [configured]
    : [path.join(ROOT, "data/lexicon/fa-words.txt"), path.join(ROOT, "data/lexicon/dastkhat-words.txt")];
  const sourceKey = files.join("\0");
  if (lexicon && sourceKey === lexiconSourceKey) return lexicon;
  const words = new Set();
  for (const file of files) {
    try {
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const word = normalise(line.trim());
        if (word) words.add(word);
      }
    } catch {
      // A missing supplement is optional; a missing base list simply leaves fewer hints.
    }
  }
  lexicon = words;
  lexiconSourceKey = sourceKey;
  return lexicon;
}

/** The same normalisation the app uses: Arabic yeh/kaf to Persian, and the zero-width joiner kept. */
function normalise(value) {
  return String(value || "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/[٠-٩]/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[digit.charCodeAt(0) - 0x0660])
    .replace(/[«»"'“”،؛.,:()\[\]]/g, "")
    .replace(/\u200c/g, "\u200c")
    .trim();
}

function isNumericToken(value) {
  return /^[0-9۰-۹٠-٩]+(?:[.,٫٬/][0-9۰-۹٠-٩]+)*(?:%|٪)?$/u.test(String(value || ""));
}

function unknownWords(reading) {
  const words = loadLexicon();
  const seen = new Map();
  for (const raw of reading.split(/[\s\u200c]+/)) {
    const word = normalise(raw);
    if (!word || word.length < 2) continue;
    if (isNumericToken(word)) continue;
    if (words.has(word)) continue;
    // A half-space (ZWNJ) is a spelling choice, not a misspelling: «می‌ماند», «سخن‌های»,
    // «خرده‌فرهنگ‌ها» are all correct words whose joined form is what a word list usually stores.
    // Checking only the exact form flagged four correct words on the operator's essay.
    if (words.has(word.replace(/\u200c/g, ""))) continue;
    seen.set(word, (seen.get(word) || 0) + 1);
  }
  return [...seen.keys()];
}

function editDistance(a, b, limit = 2) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      if (current[j] < best) best = current[j];
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}

function suggestions(word) {
  if (!word || word.length > 30) return [];
  const words = loadLexicon();
  const hits = [];
  // Only nearby spellings: a broader search over 100k words per unknown word would dominate runtime.
  for (const candidate of words) {
    if (Math.abs(candidate.length - word.length) > 1) continue;
    const distance = editDistance(word, candidate, 1);
    if (distance <= 1) hits.push(candidate);
    if (hits.length >= 4) break;
  }
  return hits;
}

/* ── cleanup ── */

/**
 * Remove the model's own commentary from a reading.
 *
 * Even with thinking switched off, a model occasionally narrates: «Wait, line 5:`, `Let me verify».
 * Those lines are not handwriting, and a teacher reading a transcript cannot be expected to tell
 * them apart from the student's words. The rules are deliberately narrow — an English sentence
 * fragment at the start of a line, or a line that is mostly Latin letters while carrying no Persian
 * text — because the opposite mistake (deleting a real answer because it contained "RAM") would be
 * far worse.
 */
function cleanReading(text) {
  const KEEP_LATIN = /^(?:RAM|ROM|CPU|ALU|I\/O|URL|HTTP|PC|USB|AI|IT)\b/i;
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^(?:wait|let me|let's|okay|so |the |it says|line \d|note:|actually|hmm|looking at)/i.test(line)) return false;
      const persian = (line.match(/[\u0600-\u06FF]/g) || []).length;
      const latin = (line.match(/[A-Za-z]/g) || []).length;
      if (latin > persian && !KEEP_LATIN.test(line) && persian < 3) return false;
      // Backticks are never handwriting: they are the model quoting itself, usually mid-correction.
      if (/`/.test(line)) return false;
      // A line carrying mostly English words is narration even when a Persian word is embedded in it
      // («… (there's a kasra under r?)»). Counted as words, not letters, because a Persian sentence
      // with one English acronym is a reading, while an English aside with one Persian quote is not.
      const words = line.split(/\s+/).filter(Boolean);
      const latinWords = words.filter((word) => /^[A-Za-z][A-Za-z'?.,:;()-]*$/.test(word) && !KEEP_LATIN.test(word)).length;
      /*
       * A reading line does not contain an English word *after* its Persian words. Narration does:
       * «ارد فرای ایراندوست (there's a kasra under r? …)» starts in Persian and slides into English,
       * which is exactly the shape of a model explaining itself. Ordinary readings also carry Latin
       * acronyms — «RAM و ROM» — so the test looks for English words in the tail, not anywhere.
       */
      const firstLatin = words.findIndex((word) => /^[A-Za-z]/.test(word) && !KEEP_LATIN.test(word));
      const tail = firstLatin >= 0 ? words.slice(firstLatin) : [];
      const tailLatin = tail.filter((word) => /^[A-Za-z][A-Za-z'?.,:;()-]*$/.test(word)).length;
      if (tail.length >= 3 && tailLatin / tail.length > 0.5) return false;
      if (words.length >= 4 && latinWords / words.length > 0.5) return false;
      return true;
    })
    .join("\n");
}

/* ── scoring ──────────────────────────────────────────────────────────────────────────────── */

function tokens(reading) {
  return reading.split(/\s+/).map(normalise).filter(Boolean);
}

/** How much two readings of the same page agree — the only ground truth available without a keyholder. */
function agreement(a, b) {
  const left = tokens(a);
  const right = tokens(b);
  if (!left.length || !right.length) return 0;
  const counts = new Map();
  for (const token of left) counts.set(token, (counts.get(token) || 0) + 1);
  let same = 0;
  for (const token of right) {
    const count = counts.get(token) || 0;
    if (count > 0) { same += 1; counts.set(token, count - 1); }
  }
  return Math.round((2 * same) / (left.length + right.length) * 1000) / 10;
}

function plausibility(reading) {
  const words = tokens(reading);
  if (!words.length) return 0;
  const dictionary = loadLexicon();
  const known = words.filter((word) => dictionary.has(word) || dictionary.has(word.replace(/\u200c/g, "")) || isNumericToken(word)).length;
  return Math.round((known / words.length) * 1000) / 10;
}

/* ── the run ──────────────────────────────────────────────────────────────────────────────── */

function modeLabel(mode) {
  return {
    L: "ل) فقط بازبینی زبانی (بدون تصویر، مدل متنی)",
    B: "ب) شش نوار افقی مساوی",
    C: "ج) خط‌به‌خط با برشگر برنامه",
    D: "د) خط‌به‌خط + بزرگ‌نمایی و کنتراست",
  }[mode] || mode;
}

async function readPage(file, mode, split) {
  if (mode === "L") return languageOnly(file, options.reference || path.join(ROOT, ".reads", `${path.basename(file).replace(/\.jpe?g$/i, "")}.txt`));
  const hint = hintFor(file);
  const instruction = `${hint}\n\nمتن این تصویر را بخوان و بازنویسی کن.`.trim();
  if (mode === "A") {
    const page = await wholePage(file);
    const result = await chat({ model: options.visionModel, system: READING_SYSTEM, user: instruction, images: [page.data], maxTokens: options.maxTokens || 2048 });
    return { ...result, crops: 1, note: `${page.width}×${page.height}` };
  }
  if (mode === "B") {
    const crops = split[file].bands;
    const pieces = [];
    for (const crop of crops) {
      const result = await chat({
        model: options.visionModel,
        system: READING_SYSTEM,
        user: `${hint}\n\nاین نوار ${crops.length} نوار یک برگه است. فقط متن همین نوار را بخوان.`.trim(),
        images: [crop.data],
        maxTokens: 1024,
      });
      pieces.push(result.answer);
    }
    return { answer: pieces.filter(Boolean).join("\n"), ms: 0, crops: crops.length, note: `${crops.length} نوار` };
  }
  const source = mode === "D" ? split[file].sharpParts : split[file].lineParts;
  const pieces = [];
  let total = 0;
  for (const crop of source) {
    const result = await chat({
      model: options.visionModel,
      system: READING_SYSTEM,
      user: `${hint}\n\nاین تصویر بخشی از یک برگه است، چند خط پشت سر هم. فقط متن همین بخش را بخوان.`.trim(),
      images: [crop.data],
      maxTokens: 1024,
    });
    total += result.ms;
    pieces.push(result.answer);
  }
  return { answer: pieces.filter(Boolean).join("\n"), ms: total, crops: source.length, note: `${source.length} بخش` };
}

async function main() {
  if (!KEY) throw new Error(`${PROVIDER === "gemini" ? "GEMINI_API_KEY" : PROVIDER === "openrouter" ? "OPENROUTER_API_KEY" : "TOKENROUTER_API_KEY"} is not set`);
  if (!options.images || !options.images.length) throw new Error("--images is required");
  if (!options.visionModel) throw new Error("--vision-model is required (the model that must see the page)");
  if (options.images.length === 1 && /^auto$/i.test(options.images[0])) {
    // The operator's three pages, by name. Not "every jpg in .reads": that directory also holds the
    // derived crops this bench produced on earlier rounds, and reading those would score the code
    // against itself instead of against a photograph.
    const originals = ["0fbceb1c5fee45358cf3f8228ab54129.jpg", "233405_300.jpg", "357025_274.jpg"]
      .map((name) => path.join(ROOT, ".reads", name))
      .filter((file) => fs.existsSync(file));
    options.images = originals.length ? originals : fs.readdirSync(path.join(ROOT, ".reads")).filter((name) => /\.jpe?g$/i.test(name)).map((name) => path.join(ROOT, ".reads", name));
    process.stderr.write(`  images: ${options.images.map((file) => path.basename(file)).join(", ")}\n`);
  }
  const missing = options.images.filter((file) => !fs.existsSync(file));
  if (missing.length) throw new Error(`missing files: ${missing.join(", ")}`);

  const started = Date.now();
  let models = [];
  try {
    models = await catalogue();
  } catch (error) {
    process.stderr.write(`  catalogue unavailable: ${String(error.message || error)}\n`);
  }
  if (models.length) process.stderr.write(`  ${models.length} models visible to this key\n`);
  let visionFailure = "";
  if (/^auto$/i.test(options.visionModel || "") || !options.visionModel) {
    try {
      const candidates = visionCandidates(models);
      if (!candidates.length) throw new Error(`this key can only see ${models.length} model(s) and none of them accepts an image`);
      /*
       * Ask each candidate to name a digit on a 96-pixel-wide picture before committing the pages to
       * it. One tiny request per candidate is cheaper than a run that fails on the first page, and it
       * is the difference between "the model is retired" and "the key is not entitled": both return an
       * error, and only one of them is fixed by trying the next model.
       */
      let chosen = "";
      let lastReason = "";
      for (const candidate of candidates.slice(0, 6)) {
        try {
          const probe = await chat({ model: candidate, system: "Answer with the digit only.", user: "What digit is in this image?", images: [PROBE_IMAGE], maxTokens: 200 });
          if (probe.answer && probe.answer.trim()) { chosen = candidate; process.stderr.write(`  probe ok on ${candidate}: «${probe.answer.slice(0, 12)}»\n`); break; }
          lastReason = `answered nothing (finish: ${probe.finish || "?"})`;
        } catch (error) {
          lastReason = String(error.message || error).slice(0, 200);
          process.stderr.write(`  probe failed on ${candidate}: ${lastReason}\n`);
        }
      }
      if (!chosen) throw new Error(`no model on this key answered a picture: ${lastReason}`);
      options.visionModel = chosen;
      process.stderr.write(`  reading model chosen by probe: ${options.visionModel}\n`);
    } catch (error) {
      // Not fatal: the language half still runs, on the reference reading, and the report states
      // plainly that no image was read and why. A failed run that explains the cause is worth more
      // than a green run that quietly skipped the reading.
      visionFailure = String(error.message || error);
      options.visionModel = "";
      process.stderr.write(`  no vision model available: ${visionFailure}\n`);
    }
  }
  if (options.reviewModel && /^auto$/i.test(options.reviewModel)) {
    // The free tier is text-only by design; it is only ever used for language, never for a page.
    const free = models.map((model) => String(model.id)).find((id) => /-free$|:free$/i.test(id));
    options.reviewModel = free || "";
    process.stderr.write(`  review model: ${options.reviewModel || "(none free found, skipping)"}\n`);
  }
  const split = await loadSplitter();
  /*
   * Order of work: every page once, cheapest mode first, before any page gets a second mode.
   *
   * The first paced run proved why this matters. It read the worksheet completely and beautifully,
   * then the free tier's daily cap (20 requests) stopped it — and pages two and three, which had not
   * been touched yet, got nothing at all. A reading of all three pages in one mode is worth more than
   * a comparison on one page, so the order is: mode A on every page, then C, then B. Whatever the
   * quota allows, the operator gets the widest coverage it can buy.
   */
  const MODE_ORDER = ["A", "C", "B", "D", "L"];
  const tasks = [];
  for (const mode of [...options.modes].sort((a, b) => MODE_ORDER.indexOf(a) - MODE_ORDER.indexOf(b))) {
    for (const file of options.images) tasks.push({ file, mode });
  }
  const results = [];
  const byFile = new Map();
  for (const file of options.images) {
    const page = { file, title: path.basename(file), modes: {} };
    byFile.set(file, page);
    results.push(page);
  }

  /*
   * Resume from the previous run.
   *
   * A free tier allows twenty requests a day — about one page, one mode. A comparison of three pages
   * across three modes therefore takes several days, and it is worthless if each day throws away the
   * last one's work. So the bench writes a small JSON next to the report, and a later run keeps every
   * reading that already exists: a mode that was read is not paid for twice, and a mode that the
   * quota blocked is attempted first today.
   */
  if (options.resume && fs.existsSync(options.resume)) {
    try {
      const previous = JSON.parse(fs.readFileSync(options.resume, "utf8"));
      let kept = 0;
      for (const old of previous.pages || []) {
        const page = byFile.get(old.file);
        if (!page) continue;
        for (const [mode, entry] of Object.entries(old.modes || {})) {
          if (!entry || entry.error || !entry.answer) continue;
          page.modes[mode] = { ...entry, fromPreviousRun: old.readAt || previous.startedAt };
          kept += 1;
        }
      }
      if (kept) process.stderr.write(`  resumed ${kept} reading(s) from the previous run\n`);
    } catch (error) {
      process.stderr.write(`  could not resume: ${String(error.message || error)}\n`);
    }
  }
  // Attemp the unread and the quota-blocked work first.
  const needsWork = (file, mode) => {
    const entry = byFile.get(file).modes[mode];
    return !entry || (!entry.answer && !entry.skipped);
  };
  tasks.sort((a, b) => Number(needsWork(b.file, b.mode)) - Number(needsWork(a.file, a.mode)));
  for (const task of tasks) {
    const { file, mode } = task;
    const page = byFile.get(file);
    if (!needsWork(file, mode)) {
      process.stderr.write(`  ${path.basename(file)} · ${mode} · already read, keeping it\n`);
      continue;
    }
    {
      let entry;
      if (!options.visionModel && mode !== "L") {
        page.modes[mode] = { mode, error: `تصویری خوانده نشد: ${visionFailure || "مدل بینایی پیکربندی نشده"}`, unknown: [], plausible: 0 };
        continue;
      }
      try {
        const result = await readPage(file, mode, split);
        // Clean first, analyse second: a word list built from the model's narration would report
        // «Wait» and «line» as unknown Persian words, which is both wrong and confusing.
        const reading = cleanReading(result.answer);
        entry = {
          mode,
          answer: reading,
          crops: result.crops,
          note: result.note,
          ms: result.ms,
          unknown: unknownWords(reading),
          plausible: plausibility(reading),
        };
        if (entry.unknown.length) {
          try {
            // Suggestions are evidence for the reviewer, not a correction: a word one edit from a
            // dictionary word may be a perfectly good handwritten word the lexicon lacks. Every step
            // here is guarded, because one unusual token must not be able to end a whole run — that
            // is exactly what "Invalid array length" did to the first covered run.
            const pairs = [];
            for (const word of entry.unknown.slice(0, 25)) pairs.push([word, suggestions(word) || []]);
            entry.hints = Object.fromEntries(pairs);
          } catch (error) {
            entry.hints = {};
            entry.hintsError = String(error.message || error).slice(0, 200);
          }
        }
        if (options.reviewModel && result.answer) {
          try {
            const review = await chat({
              model: options.reviewModel,
              system: REVIEW_SYSTEM,
              user: JSON.stringify({ reading: result.answer, unknown: entry.unknown.slice(0, 40), hints: entry.hints || {} }),
              images: [],
              maxTokens: 6000,
            });
            entry.reviewRaw = review.answer;
            entry.reviewMs = review.ms;
            const match = review.answer.match(/\{[\s\S]*\}/);
            if (match) {
              const parsed = JSON.parse(match[0]);
              entry.fixes = Array.isArray(parsed.fixes) ? parsed.fixes : [];
            }
          } catch (error) {
            entry.reviewError = String(error.message || error).slice(0, 300);
          }
        }
      } catch (error) {
        entry = { mode, error: String(error.message || error).slice(0, 500), unknown: [], plausible: 0 };
      }
      page.modes[mode] = entry;
      process.stderr.write(`  ${path.basename(file)} · ${mode} · ${entry.error ? `FAILED ${entry.error.slice(0, 80)}` : `${entry.answer.split("\n").length} lines, ${entry.plausible}% known words`}\n`);
      if (quotaExhausted) {
        // Record the gap honestly rather than leaving a silent hole.
        for (const rest of tasks.slice(tasks.indexOf(task) + 1)) {
          byFile.get(rest.file).modes[rest.mode] = { mode: rest.mode, error: quotaExhausted, unknown: [], plausible: 0, skipped: true };
        }
        break;
      }
    }
  }
  for (const page of results) {
    // Cross-reading agreement: the modes disagreeing with each other is itself the finding, because
    // two independent passes that differ on a word mean that word is not really read.
    const ok = options.modes.filter((mode) => page.modes[mode] && !page.modes[mode].error && page.modes[mode].answer);
    page.visionFailure = visionFailure;
    page.agreement = {};
    for (let i = 0; i < ok.length; i += 1) {
      for (let j = i + 1; j < ok.length; j += 1) {
        page.agreement[`${ok[i]}~${ok[j]}`] = agreement(page.modes[ok[i]].answer, page.modes[ok[j]].answer);
      }
    }
    // `results` already holds every page (built before the read loop so the report lists all three
    // even when the quota stops early). Pushing here again grew the array while it was being
    // iterated — the crash that ended a run with "Invalid array length".
  }

  const report = buildReport(results, started, visionFailure);
  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true });
    fs.writeFileSync(options.out, report);
    // The machine-readable twin: what the next run resumes from. Kept beside the report so the two
    // can never disagree about what was read.
    const jsonPath = options.out.replace(/\.md$/, "") + ".json";
    fs.writeFileSync(jsonPath, JSON.stringify({
      startedAt: started,
      provider: PROVIDER,
      visionModel: options.visionModel,
      reviewModel: options.reviewModel,
      quotaExhausted,
      pages: results.map((page) => ({
        file: page.file,
        title: page.title,
        readAt: Date.now(),
        agreement: page.agreement || {},
        modes: page.modes,
      })),
    }, null, 1));
    process.stderr.write(`\nreport: ${options.out}\n`);
  } else {
    process.stdout.write(report);
  }
}

/**
 * The report is Persian and written for the operator, not for a log server: each mode gets its
 * reading verbatim, the two numbers that mean something (share of dictionary words, agreement with
 * the other modes), and the reviewer's corrections listed separately so nothing is silently fixed.
 */
function buildReport(results, started, visionFailure) {
  const lines = [];
  lines.push(`# خوانش عکس‌ها — ${PROVIDER === "gemini" ? "Google Gemini" : PROVIDER === "openrouter" ? "OpenRouter" : "TokenRouter"}`, "");
  lines.push(`- سرویس‌دهنده: \`${PROVIDER}\``);
  lines.push(`- مدل بینایی (خواندن): \`${options.visionModel || "—"}\``);
  lines.push(`- مدل بازبینی (رایگان، بدون تصویر): ${options.reviewModel ? `\`${options.reviewModel}\`` : "—"}`);
  lines.push(`- حالت‌ها: ${options.modes.map(modeLabel).join(" · ")}`);
  lines.push(`- مدت اجرا: ${Math.round((Date.now() - started) / 1000)} ثانیه · ${requests} درخواست · ${imageCount} تصویر ارسالی`);
  lines.push("");
  if (quotaExhausted) {
    lines.push(`> **سهمیهٔ روزانه تمام شد.** ${quotaExhausted}`);
    lines.push("");
  }
  if (visionFailure) {
    lines.push(`> **تصویر خوانده نشد.** ${visionFailure}`);
    lines.push("> این گزارش فقط نیمهٔ زبانی کار را نشان می‌دهد؛ هیچ مدلی این عکس‌ها را ندیده است.");
    lines.push("");
  }
  lines.push("> «واژه‌های شناخته‌شده» سهم توکن‌هایی است که در واژگان پیش‌فرض ۱۰۱٬۰۴۳‌واژه‌ای (Lilak به‌علاوهٔ مکمل ۲۳۶‌واژه‌ای DastKhat) هستند یا عدد تشخیص داده می‌شوند. این فقط شاخص واژگانی است، نه CER/WER یا دقت OCR؛ افزودن واژه‌ها به‌تنهایی خوانش را بهتر نمی‌کند و خوانش را خودکار تأیید نمی‌کند.");
  lines.push("> عدد «توافق» درصد هم‌خوانی دو حالت مستقل است؛ جایی که حالت‌ها اختلاف دارند، آن واژه واقعاً خوانده نشده.");
  lines.push("");
  for (const page of results) {
    lines.push(`## ${page.title}`, "");
    const modes = Object.values(page.modes);
    lines.push("| حالت | بخش‌ها | خط | واژهٔ ناشناس | واژه‌های شناخته‌شده |");
    lines.push("|---|---|---|---|---|");
    for (const entry of modes) {
      if (entry.error) {
        lines.push(`| ${modeLabel(entry.mode)} | — | — | — | خطا: ${entry.error.slice(0, 120)} |`);
        continue;
      }
      lines.push(`| ${modeLabel(entry.mode)} | ${entry.crops} | ${entry.answer.split("\n").filter(Boolean).length} | ${entry.unknown.length} | ${entry.plausible}٪ |`);
    }
    lines.push("");
    if (Object.keys(page.agreement).length) {
      lines.push(`توافق حالت‌ها: ${Object.entries(page.agreement).map(([pair, value]) => `${pair} = ${value}٪`).join(" · ")}`, "");
    }
    for (const entry of modes) {
      lines.push(`### ${modeLabel(entry.mode)}`, "");
      if (entry.error) {
        lines.push("```", entry.error, "```", "");
        continue;
      }
      lines.push("```", entry.answer || "(خالی)", "```", "");
      if (entry.unknown.length) lines.push(`واژه‌های ناشناس: ${entry.unknown.slice(0, 40).join("، ")}`, "");
      if (entry.fixes && entry.fixes.length) {
        lines.push("اصلاح‌های پیشنهادی بازبین (اعمال نشده‌اند):", "");
        for (const fix of entry.fixes.slice(0, 40)) {
          lines.push(`- «${fix.from}» → «${fix.to}»${fix.why ? ` — ${String(fix.why).slice(0, 120)}` : ""}${fix.confidence !== undefined ? ` (${fix.confidence})` : ""}`);
        }
        lines.push("");
      }
      if (entry.reviewFinish === "length") lines.push("بازبین به سقف توکن رسید و پاسخ کامل نشد (فقط فکر کرد).", "");
      if (entry.reviewError) lines.push(`بازبین خطا داد: ${entry.reviewError}`, "");
      else if (!entry.fixes || !entry.fixes.length) {
        lines.push("بازبین هیچ اصلاحی پیشنهاد نداد" + (entry.reviewRaw ? ` (پاسخ: ${String(entry.reviewRaw).slice(0, 200)})` : " (پاسخ خالی)"), "");
      }
    }
  }
  return lines.join("\n");
}

if (require.main === module) {
  main().catch((error) => {
    // The message alone was not enough to locate a crash: "Invalid array length" says nothing about
    // which line threw it. The stack goes to stderr so the run's log tail names the file and line.
    process.stderr.write(`\n${String(error.message || error)}\n${String(error.stack || "").split("\n").slice(1, 5).join("\n")}\n`);
    process.exit(1);
  });
}

// Also expose the pure vocabulary helpers so they can be tested without starting a paid model run.
module.exports = { isNumericToken, loadLexicon, plausibility, unknownWords };
