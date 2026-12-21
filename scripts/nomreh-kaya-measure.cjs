#!/usr/bin/env node
"use strict";

// Measures the size of the request Nomreh actually sends for one sheet.
//
//   npm run kaya:measure             # describe the last graded file
//   npm run kaya:measure -- <file>   # describe one of your own files
//
// Provider byte and attachment ceilings apply per request. The app preserves PDF
// page order and splits page images into provider-sized calls, so the total PDF
// size alone is not a rejection. This tool renders every page, estimates those
// ordered batches, and highlights a page or plan that cannot fit the real limits.
// Nothing leaves the machine, nothing is written, and no key is read.

const path = require("node:path");
const { ensureNode22 } = require("./lib/plesk-node-delegate.cjs");

if (!ensureNode22(__filename)) process.exit(2);

const fs = require("node:fs");

// Mirrors lib/server/pdf-vision.ts, which is where these numbers are set.
const MAX_PAGE_PIXELS = 20_000_000;
const setting = (name, fallback, min, max) => {
  const text = String(process.env[name] ?? "").trim();
  const value = Number(text);
  return !text || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, Math.round(value)));
};
const MAX_PAGE_DIMENSION = setting("NOMREH_PAGE_MAX_PX", 3600, 1200, 4000);
const RENDER_SCALE = setting("NOMREH_PAGE_RENDER_DPI", 300, 72, 450) / 72;
const JPEG_QUALITY = setting("NOMREH_PAGE_JPEG_QUALITY", 94, 60, 95);
const MB = 1024 * 1024;
// Match the page-image batching limits in lib/server/provider-traits.ts.
const LIMITS = [
  { label: "Kaya / raster gateways", maxFiles: 5, maxBytes: 24 * MB },
  { label: "Gemini (image path)", maxFiles: 10, maxBytes: 14 * MB },
  { label: "OpenAI (image path)", maxFiles: 10, maxBytes: 40 * MB },
  { label: "Other raster providers", maxFiles: 5, maxBytes: 24 * MB },
];
const MAX_SHARED_CALLS = 120;

function megabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function head(title) {
  console.log(`\n== ${title}`);
}

function planBatches(pageBytes, maxFiles, maxBytes) {
  const batches = [];
  let current = [];
  let currentBytes = 0;
  for (const bytes of pageBytes) {
    if (bytes > maxBytes) return { batches, oversizedPage: bytes };
    if (current.length && (current.length >= maxFiles || currentBytes + bytes > maxBytes)) {
      batches.push({ files: current.length, bytes: currentBytes });
      current = [];
      currentBytes = 0;
    }
    current.push(bytes);
    currentBytes += bytes;
  }
  if (current.length) batches.push({ files: current.length, bytes: currentBytes });
  return { batches, oversizedPage: 0 };
}

function report(limit, pageBytes) {
  const plan = planBatches(pageBytes, limit.maxFiles, limit.maxBytes);
  const largest = plan.batches.reduce((value, batch) => Math.max(value, batch.bytes), 0);
  const largestPercent = Math.round((largest / limit.maxBytes) * 100);
  const tooManyCalls = plan.batches.length > MAX_SHARED_CALLS;
  console.log(`  ${limit.label.padEnd(27)} ${String(pageBytes.length).padStart(4)} page image(s), ${String(plan.batches.length).padStart(3)} request(s), largest ${megabytes(largest)} / ${megabytes(limit.maxBytes)} (${largestPercent}%)`);
  if (plan.oversizedPage) console.log(`    One rendered page is ${megabytes(plan.oversizedPage)}, over the per-request byte ceiling.`);
  if (tooManyCalls) console.log(`    This complete plan exceeds the shared ${MAX_SHARED_CALLS}-request safety window.`);
  return { ...plan, tooManyCalls };
}

function measureImage(file) {
  let NapiCanvas = null;
  try {
    NapiCanvas = require("@napi-rs/canvas");
  } catch {
    NapiCanvas = null;
  }
  const original = fs.statSync(file).size;
  if (!NapiCanvas) {
    console.log(`  ${path.basename(file)} is ${megabytes(original)} on disk; the canvas module is missing so the re-encode cannot be measured.`);
    return original;
  }
  const { loadImage, createCanvas } = NapiCanvas;
  return loadImage(file).then((image) => {
    const scale = Math.min(RENDER_SCALE, MAX_PAGE_DIMENSION / image.width, MAX_PAGE_DIMENSION / image.height, Math.sqrt(MAX_PAGE_PIXELS / (image.width * image.height)));
    const canvas = createCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    const encoded = canvas.toBuffer("image/jpeg", JPEG_QUALITY);
    console.log(`  ${path.basename(file)}: ${image.width}x${image.height} → ${canvas.width}x${canvas.height} JPEG, ${megabytes(encoded.length)} (${megabytes(original)} on disk)`);
    return encoded.length;
  });
}

async function renderPdf(file) {
  let pdfjs;
  try {
    pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  } catch {
    return { pages: 0, rendered: 0, bytes: 0, pageBytes: [], note: "pdfjs-dist was not loadable here" };
  }
  const data = new Uint8Array(fs.readFileSync(file));
  const pdfjsRoot = path.join(__dirname, "..", "node_modules", "pdfjs-dist");
  const assetDirectory = (name) => path.join(pdfjsRoot, name).split(path.sep).join("/") + "/";
  const loadingTask = pdfjs.getDocument({
    data,
    useSystemFonts: false,
    cMapUrl: assetDirectory("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: assetDirectory("standard_fonts"),
    wasmUrl: assetDirectory("wasm"),
  });
  const document = await loadingTask.promise;
  // There is no page-count cutoff: measure every page in order, just as the app does.
  const pages = document.numPages;
  let NapiCanvas = null;
  try {
    NapiCanvas = require("@napi-rs/canvas");
  } catch {
    NapiCanvas = null;
  }
  if (!NapiCanvas) {
    await loadingTask.destroy();
    return { pages, rendered: 0, bytes: 0, pageBytes: [], note: "the canvas module is missing" };
  }
  let total = 0;
  const pageBytes = [];
  for (let pageNumber = 1; pageNumber <= pages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(RENDER_SCALE, MAX_PAGE_DIMENSION / base.width, MAX_PAGE_DIMENSION / base.height, Math.sqrt(MAX_PAGE_PIXELS / (base.width * base.height)));
    const viewport = page.getViewport({ scale });
    let width = Math.max(1, Math.min(MAX_PAGE_DIMENSION, Math.ceil(viewport.width)));
    let height = Math.max(1, Math.min(MAX_PAGE_DIMENSION, Math.ceil(viewport.height)));
    if (width * height > MAX_PAGE_PIXELS) {
      const correction = Math.sqrt(MAX_PAGE_PIXELS / (width * height));
      width = Math.max(1, Math.floor(width * correction));
      height = Math.max(1, Math.floor(height * correction));
      while (width * height > MAX_PAGE_PIXELS) {
        if (width >= height) width -= 1;
        else height -= 1;
      }
    }
    const canvas = NapiCanvas.createCanvas(width, height);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    const size = canvas.toBuffer("image/jpeg", JPEG_QUALITY).length;
    pageBytes.push(size);
    total += size;
    page.cleanup();
    canvas.width = 1;
    canvas.height = 1;
  }
  await loadingTask.destroy();
  return { pages: document.numPages, rendered: pages, bytes: total, pageBytes, note: "" };
}

async function main() {
  console.log(`Nomreh request size — node ${process.version}`);

  const argument = process.argv.slice(2).find((value) => !value.startsWith("-"));
  head("which file");
  let file = argument || "";
  if (!file) {
    // The most recent graded sheet is the one worth measuring: it is the real
    // case, with the real scanner, and the real size.
    const dataDir = process.env.NOMREH_DATA_DIR || path.resolve(__dirname, "..", "..", "nomreh-data");
    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch {
      DatabaseSync = null;
    }
    if (!DatabaseSync) {
      console.log("  No file given, and node:sqlite is missing, so the last graded sheet cannot be found.");
      console.log("  Run: npm run kaya:measure -- path/to/sheet.pdf");
      return;
    }
    const dbFile = path.join(dataDir, "nomreh.db");
    if (!fs.existsSync(dbFile)) {
      console.log(`  No database at ${dbFile}; pass a file instead.`);
      return;
    }
    const db = new DatabaseSync(dbFile, { readOnly: true });
    let row = null;
    for (const table of ["grading_files", "files", "uploads"]) {
      try {
        row = db.prepare(`SELECT * FROM ${table} ORDER BY rowid DESC LIMIT 1`).get();
        if (row) break;
      } catch {
        /* table not present */
      }
    }
    db.close();
    if (!row) {
      console.log("  No stored file was found; pass a file instead: npm run kaya:measure -- sheet.pdf");
      return;
    }
    const candidate = row.stored_name || row.path || row.storage_path || row.name;
    console.log(`  Last stored file: ${candidate}`);
    file = candidate && fs.existsSync(candidate) ? candidate : "";
    if (!file) {
      console.log("  The stored file is not on this path; pass it directly: npm run kaya:measure -- <file>");
      return;
    }
  }
  if (!fs.existsSync(file)) {
    console.log(`  File not found: ${file}`);
    return;
  }
  console.log(`  ${file} (${megabytes(fs.statSync(file).size)})`);

  const extension = path.extname(file).toLowerCase();
  let pageBytes = [];

  if (extension === ".pdf") {
    head("PDF rendered page-by-page (no page-count cutoff)");
    const result = await renderPdf(file);
    if (result.note) console.log(`  ${result.note}`);
    console.log(`  ${result.pages} page(s), ${result.rendered} rendered in order; total ${megabytes(result.bytes)} JPEG`);
    pageBytes = result.pageBytes;
  } else if (/\.(jpe?g|png)$/.test(extension)) {
    head("image, re-encoded for the page-image path");
    pageBytes = [await measureImage(file)];
  } else {
    console.log(`  ${extension} is not an image or a PDF; measuring the file as one attachment.`);
    pageBytes = [fs.statSync(file).size];
  }

  if (!pageBytes.length) {
    console.log("  No page image was measured, so this is not a successful size check.");
    console.log("\nKAYA_MEASURE_INCOMPLETE");
    process.exitCode = 1;
    return;
  }

  head("estimated page-image requests per provider");
  console.log("  Counts are based on the app's per-request image/file-byte batcher. For native-PDF paths, the provider receives the original PDF instead.");
  const plans = LIMITS.map((limit) => ({ limit, plan: report(limit, pageBytes) }));
  const kayaPlan = plans[0].plan;

  console.log("");
  if (kayaPlan.oversizedPage) {
    console.log("  VERDICT: one rendered page exceeds Kaya's per-request image-byte ceiling; the server must stop with an explicit provider-size error.");
    console.log("\nKAYA_MEASURE_PAGE_TOO_LARGE");
  } else if (kayaPlan.tooManyCalls) {
    console.log(`  VERDICT: the complete image plan exceeds the shared ${MAX_SHARED_CALLS}-request host safety window and must be refused before sending.`);
    console.log("\nKAYA_MEASURE_OVER_BUDGET");
  } else if (kayaPlan.batches.length > 1) {
    console.log(`  VERDICT: the pages fit in ${kayaPlan.batches.length} ordered request(s); total size alone is not an error because the app batches the PDF.`);
    console.log("\nKAYA_MEASURE_BATCHED");
  } else {
    console.log("  VERDICT: one page-image request fits the measured file-count and byte limits.");
    console.log("\nKAYA_MEASURE_OK");
  }
}

main().catch((error) => {
  console.log(`\nmeasurement aborted: ${(error && error.message) || error}`);
  console.log("\nKAYA_MEASURE_ABORTED");
});
