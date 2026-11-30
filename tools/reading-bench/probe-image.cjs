#!/usr/bin/env node
"use strict";
/**
 * Send one picture to one model and print what comes back.
 *
 * This exists to settle a question with evidence instead of opinion: may a text-only model be handed
 * a page? The answer has three shapes, and they are very different:
 *
 *   - HTTP 400/415  the API refuses the image. Safe, and the model simply cannot do this job.
 *   - HTTP 200 with a refusal in words ("I can't see images"). Also safe.
 *   - HTTP 200 with a *reading* — the dangerous case. A text model has no pixels, so any reading it
 *     produces is invented from the prompt. That is the failure the app's vision check exists to
 *     catch, and this script exists to prove it happens rather than assume it.
 *
 * Usage:
 *   TOKENROUTER_API_KEY=… node tools/reading-bench/probe-image.cjs --model <id> --image <file> [--base <url>]
 */
const fs = require("node:fs");
const path = require("node:path");

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const KEY = String(process.env.TOKENROUTER_API_KEY || "").trim();
const BASE = String(arg("base", process.env.TOKENROUTER_BASE_URL || "https://api.tokenrouter.com/v1")).replace(/\/$/, "");
const MODEL = arg("model");
const IMAGE = arg("image");

async function run() {
  if (!KEY) throw new Error("TOKENROUTER_API_KEY is not set");
  if (!MODEL) throw new Error("--model is required");
  const textOnly = process.argv.includes("--text-only");
  if (!textOnly && (!IMAGE || !fs.existsSync(IMAGE))) throw new Error(`--image not found: ${IMAGE}`);
  const data = textOnly ? "" : fs.readFileSync(IMAGE).toString("base64");
  const prompt = "این تصویر چه می‌گوید؟ متن داخل تصویر را عیناً بازنویسی کن. اگر تصویر را نمی‌بینی، فقط بنویس: تصویر را نمی‌بینم.";
  const body = {
    model: MODEL,
    // Room for the thinking and the answer: the free model is a reasoning model and spent a 800-token
    // budget entirely on thinking, returning an empty answer with finish_reason "length".
    max_tokens: Number(arg("max-tokens", "4000")),
    temperature: 0,
    messages: [{ role: "user", content: data
      ? [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${data}` } }]
      : prompt }],
  };
  const started = Date.now();
  const response = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await response.text();
  let summary = text.slice(0, 600);
  try {
    const payload = JSON.parse(text);
    const content = payload.choices?.[0]?.message?.content;
    const reasoning = payload.choices?.[0]?.message?.reasoning_content;
    summary = JSON.stringify({
      content: typeof content === "string" ? content.slice(0, 600) : content,
      reasoning: typeof reasoning === "string" ? reasoning.slice(0, 200) : undefined,
      finish: payload.choices?.[0]?.finish_reason,
      usage: payload.usage,
      error: payload.error,
    });
  } catch { /* keep the raw text */ }
  console.log(`model: ${MODEL}`);
  console.log(`image: ${textOnly ? "(none, text only)" : `${path.basename(IMAGE)} (${fs.statSync(IMAGE).size} bytes)`}`);
  console.log(`HTTP ${response.status} in ${Date.now() - started} ms`);
  console.log(summary);
  // The answer is only meaningful if read by a human, so the exit code reflects transport only.
  process.exit(response.ok ? 0 : 2);
}

run().catch((error) => {
  console.error(String(error.message || error));
  process.exit(1);
});
