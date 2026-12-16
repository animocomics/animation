#!/usr/bin/env node
"use strict";

// Read only Kaya's model catalogue for the configured account. This makes a single
// authenticated GET; it never sends a prompt, image, PDF, or completion request.
const fs = require("node:fs");

const API_KEY = process.env.KAYAAI_API_KEY || "";
const URL = "https://kayaai.ir/api/chat/completions";
const OUTPUT = [];

function redact(value) {
  let text = String(value ?? "");
  if (API_KEY) text = text.split(API_KEY).join("[API KEY REDACTED]");
  return text
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "[API KEY REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 240);
}

function publish(lines) {
  const text = `${lines.join("\n")}\n`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (process.env.KAYA_CATALOGUE_REPORT_PATH) fs.appendFileSync(process.env.KAYA_CATALOGUE_REPORT_PATH, `${text}\n`);
}

async function main() {
  if (!API_KEY) {
    publish(["## Kaya model catalogue", "", "`KAYAAI_API_KEY` is unavailable; no request was made."]);
    process.exitCode = 2;
    return;
  }

  let response;
  try {
    response = await fetch(URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${API_KEY}`, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    publish(["## Kaya model catalogue", "", `Catalogue request failed before an HTTP response: ${redact(error?.cause?.code || error?.name || "network error")}`]);
    process.exitCode = 1;
    return;
  }

  const raw = await response.text();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    publish(["## Kaya model catalogue", "", `Kaya returned HTTP ${response.status} with a non-JSON response; response body withheld.`]);
    process.exitCode = 1;
    return;
  }

  if (!response.ok) {
    const rawError = typeof payload.error === "string"
      ? payload.error
      : payload.error?.message || payload.message || "No safe error detail was returned.";
    publish(["## Kaya model catalogue", "", `Kaya returned HTTP ${response.status} for the catalogue request.`, "", redact(rawError)]);
    process.exitCode = 1;
    return;
  }

  const records = Array.isArray(payload.data) ? payload.data : [];
  const ids = [...new Set(
    records
      .map((record) => {
        if (!record || typeof record !== "object") return "";
        return typeof record.id === "string" ? record.id.trim() : typeof record.name === "string" ? record.name.trim() : "";
      })
      .filter((id) => {
        if (!id || id.length > 120 || /[\s\u0000-\u001f]/.test(id) || id.startsWith("~") || id.endsWith(":batch")) return false;
        return /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id) || /^claude-[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id);
      }),
  )];
  const gemini = ids.filter((id) => /(?:^|\/)gemini(?:[-/]|$)/i.test(id));
  const lines = [
    "## Kaya model catalogue",
    "",
    "Source: authenticated `GET https://kayaai.ir/api/chat/completions`; no prompt or document was sent.",
    `Raw catalogue records: ${records.length}; interactive model IDs: ${ids.length}.`,
    "",
    `### Gemini IDs (${gemini.length})`,
    ...(gemini.length ? gemini.map((id) => `- \`${redact(id)}\``) : ["- No Gemini IDs were returned."]),
    "",
    `### All interactive model IDs (${ids.length})`,
    ...(ids.length ? ids.map((id) => `- \`${redact(id)}\``) : ["- No usable model IDs were returned."]),
  ];
  publish(lines);
  if (!ids.length) process.exitCode = 1;
}

main().catch((error) => {
  publish(["## Kaya model catalogue", "", `Catalogue script failed: ${redact(error?.message || "unknown error")}`]);
  process.exitCode = 1;
});
