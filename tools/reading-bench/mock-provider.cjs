#!/usr/bin/env node
/**
 * A local model, for testing the reading modes without a key.
 *
 * It is not an OCR engine and it does not pretend to be one: it echoes a scripted "reading",
 * one line per image it receives, and reports how many images arrived. That is exactly what is
 * needed to prove the *plumbing* — that line mode sends lines, that the reviewer receives no
 * image, that a blind model is refused — without spending a token or depending on a network.
 *
 * Point the app at it with a Kaya host override (the same mechanism used for the earlier
 * local-stub tests): NOMREH_KAYA_HOST=http://127.0.0.1:PORT
 */
const http = require("http");
const fs = require("fs");

const port = Number(process.env.MOCK_PORT || 4865);
const scriptPath = process.env.MOCK_READING || "";
const logPath = process.env.MOCK_LOG || "";
let reading = "";
try {
  if (scriptPath) reading = fs.readFileSync(scriptPath, "utf8");
} catch {
  reading = "";
}

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (request.url.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "mock-vision", input_modalities: ["text", "image"], output_modalities: ["text"] }] }));
      return;
    }
    let parsed = {};
    try { parsed = JSON.parse(body || "{}"); } catch { /* not json */ }
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    let images = 0;
    let prompt = "";
    for (const message of messages) {
      if (typeof message.content === "string") { prompt += message.content + "\n"; continue; }
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part?.type === "text") prompt += String(part.text || "") + "\n";
        if (part?.type === "image_url") images += 1;
      }
    }
    const lines = (prompt.match(/خطِ شماره\s*(\d+)/g) || []).length ? prompt : prompt;
    const scripted = reading
      ? reading.split("\n").filter(Boolean)
      : [];
    // Answer either a reading (when asked to read) or a JSON fixes object (when asked to review).
    const isReview = /"fixes"|ویراستار خوانش/.test(prompt);
    const content = isReview
      ? JSON.stringify({ fixes: [] })
      : scripted.slice(0, Math.max(1, images)).join("\n");
    if (logPath) {
      fs.appendFileSync(logPath, JSON.stringify({
        at: Date.now(),
        model: parsed.model,
        images,
        review: isReview,
        promptChars: prompt.length,
        hasLineMarkers: /خطِ شماره/.test(prompt),
        answer: content.slice(0, 120),
      }) + "\n");
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "mock",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: Math.max(1, Math.round(prompt.length / 4)), completion_tokens: Math.max(1, Math.round(content.length / 4)) },
    }));
  });
});
server.listen(port, "127.0.0.1", () => console.log(`mock provider on ${port}, reading=${scriptPath || "(none)"}`));
