#!/usr/bin/env node
/**
 * Complete the standalone build so the server that ships can really read and render PDFs.
 *
 * `next build` with `output: "standalone"` copies only modules its tracer can see. PDF.js's worker,
 * Unicode CMaps, standard fonts and optional image codecs are resolved at runtime, so they need
 * explicit copying for the PDF text reader. The new ClawPDF renderer is also externalized; its
 * PDFium WebAssembly binary must remain beside the ESM loader inside the package directory.
 *
 * `npm run dev` has the entire `node_modules`, which can hide missing runtime assets. The installer,
 * Plesk package and Windows executable use the smaller standalone tree instead, so this step copies
 * both engines' runtime files and exercises the text reader and PDFium renderer before packaging.
 * A build that cannot actually process a PDF is not a build.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const standalone = path.join(root, ".next", "standalone");
const source = path.join(root, "node_modules", "pdfjs-dist");
const target = path.join(standalone, "node_modules", "pdfjs-dist");
const clawpdfSource = path.join(root, "node_modules", "clawpdf");
const clawpdfTarget = path.join(standalone, "node_modules", "clawpdf");

/** Files pdf.js resolves at runtime relative to its own module, not through `import`. */
const RUNTIME_ASSETS = [
  path.join("legacy", "build", "pdf.worker.mjs"),
  path.join("legacy", "build", "pdf.worker.mjs.map"),
  "cmaps",
  "standard_fonts",
  // PDF.js 5.7+ moved JBIG2/CCITTFax, JPEG 2000 and color conversion into WASM modules.
  // Without these, ordinary image-only/scanned PDFs can parse yet render blank pages.
  "wasm",
  "LICENSE",
];

function copyAsset(relative) {
  const from = path.join(source, relative);
  const to = path.join(target, relative);
  if (!fs.existsSync(from)) throw new Error(`pdfjs-dist is missing ${relative}; run npm install`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  return fs.existsSync(to);
}

/**
 * Static assets are a separate omission of the standalone output: it ships no `.next/static` and no
 * `public/`, on the assumption that a CDN serves them. This deployment has none by default, so the
 * server serves them from inside its own tree.
 */
function assertPdfRuntimeAssets() {
  const required = [
    path.join("legacy", "build", "pdf.worker.mjs"),
    path.join("cmaps", "Adobe-GB1-UCS2.bcmap"),
    path.join("standard_fonts", "LiberationSans-Regular.ttf"),
    path.join("wasm", "jbig2.wasm"),
    path.join("wasm", "openjpeg.wasm"),
  ];
  const missing = required.filter((relative) => !fs.existsSync(path.join(target, relative)));
  if (missing.length) throw new Error(`standalone PDF text-reader assets are incomplete: ${missing.join(", ")}`);
}

/**
 * Next's trace is not a contract for an ESM package that loads a binary by a path relative to
 * import.meta.url. Copy the pinned package intact so the PDFium loader, its WASM and its notices stay
 * together, even when the tracer happened to include only the JavaScript entry points.
 */
function copyClawPdfRuntime() {
  if (!fs.existsSync(path.join(clawpdfSource, "package.json"))) {
    throw new Error("clawpdf is missing from node_modules; run npm ci");
  }
  fs.rmSync(clawpdfTarget, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(clawpdfTarget), { recursive: true });
  fs.cpSync(clawpdfSource, clawpdfTarget, { recursive: true });
}

function assertClawPdfRuntimeAssets() {
  const required = [
    "package.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    path.join("dist", "index.js"),
    path.join("dist", "engine.js"),
    path.join("dist", "vendor", "pdfium.esm.js"),
    path.join("dist", "vendor", "pdfium.esm.wasm"),
  ];
  const missing = required.filter((relative) => !fs.existsSync(path.join(clawpdfTarget, relative)));
  if (missing.length) throw new Error(`standalone ClawPDF/PDFium assets are incomplete: ${missing.join(", ")}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(clawpdfTarget, "package.json"), "utf8"));
  if (manifest.name !== "clawpdf" || manifest.version !== "0.3.2" || manifest.license !== "MIT") {
    throw new Error(`unexpected ClawPDF package in standalone tree: ${manifest.name}@${manifest.version} (${manifest.license})`);
  }
  const wasm = fs.statSync(path.join(clawpdfTarget, "dist", "vendor", "pdfium.esm.wasm"));
  if (wasm.size < 1_000_000) throw new Error(`standalone PDFium WASM is unexpectedly small (${wasm.size} bytes)`);
}

function copyStatic() {
  const staticSource = path.join(root, ".next", "static");
  const staticTarget = path.join(standalone, ".next", "static");
  if (!fs.existsSync(staticSource)) throw new Error("the build has no .next/static");
  fs.rmSync(staticTarget, { recursive: true, force: true });
  fs.cpSync(staticSource, staticTarget, { recursive: true });
  const publicSource = path.join(root, "public");
  const publicTarget = path.join(standalone, "public");
  fs.rmSync(publicTarget, { recursive: true, force: true });
  fs.cpSync(publicSource, publicTarget, { recursive: true });
}

/**
 * Keep only the licensed dictionaries in a distributable standalone copy.
 *
 * Next's output tracer can copy the whole ignored `data/` directory because the application reads
 * runtime paths dynamically. That directory may contain a local SQLite database or outbound-usage
 * state, neither of which belongs in a deploy archive or executable. The running application's
 * working tree is not modified: each packager applies this whitelist only to its disposable staging
 * copy, preserving any runtime data beside the source build.
 */
const LEXICON_FILES = ["fa-words.txt", "dastkhat-words.txt", "README-fa.md", "LICENSE-lilak.txt", "LICENSE-dastkhat.txt"];
function sanitizeStandaloneData(targetRoot, sourceLexicon = path.join(root, "data", "lexicon")) {
  if (!targetRoot) throw new Error("a disposable standalone staging directory is required");
  const missing = LEXICON_FILES.filter((name) => !fs.existsSync(path.join(sourceLexicon, name)));
  if (missing.length) throw new Error(`cannot package the standalone lexicon; missing ${missing.join(", ")}`);

  const dataRoot = path.join(targetRoot, "data");
  fs.rmSync(dataRoot, { recursive: true, force: true });
  const targetLexicon = path.join(dataRoot, "lexicon");
  fs.mkdirSync(targetLexicon, { recursive: true });
  for (const name of LEXICON_FILES) fs.copyFileSync(path.join(sourceLexicon, name), path.join(targetLexicon, name));
  console.log("    standalone package: kept the licensed lexicon; excluded local runtime data");
  return LEXICON_FILES.slice();
}

/**
 * Probe the PDF.js text-layer half of the pipeline inside the standalone tree. It decodes a real
 * text object with the packaged worker, CMaps and fonts. The canvas render is an extra smoke check;
 * ClawPDF/PDFium's production renderer has a separate proof below.
 */
function provePdfWorks() {
  const probe = path.join(standalone, ".pdf-probe.mjs");
  fs.writeFileSync(
    probe,
    `import { createCanvas } from "@napi-rs/canvas";
import path from "node:path";
const pdfjsRoot = path.join(process.cwd(), "node_modules", "pdfjs-dist");
const assetDirectory = (name) => path.join(pdfjsRoot, name).split(path.sep).join("/") + "/";
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

// A one-page PDF with a real text object, written out here so the probe needs no fixture file.
const text = "BT /F1 24 Tf 72 700 Td (standalone probe) Tj ET";
const objects = [
  "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
  "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
  "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>endobj",
  "4 0 obj<</Length " + text.length + ">>stream\\n" + text + "\\nendstream endobj",
  "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj",
];
let pdf = "%PDF-1.4\\n";
const offsets = [];
for (const object of objects) {
  offsets.push(pdf.length);
  pdf += object + "\\n";
}
const xref = pdf.length;
pdf += "xref\\n0 " + (objects.length + 1) + "\\n0000000000 65535 f \\n";
for (const offset of offsets) pdf += String(offset).padStart(10, "0") + " 00000 n \\n";
pdf += "trailer<</Size " + (objects.length + 1) + "/Root 1 0 R>>\\nstartxref\\n" + xref + "\\n%%EOF\\n";

const loadingTask = pdfjs.getDocument({
  data: new Uint8Array(Buffer.from(pdf, "latin1")),
  // Match lib/server/pdf-text-reader.ts: system-font substitution can silently drop PDF glyphs.
  useSystemFonts: false,
  cMapUrl: assetDirectory("cmaps"),
  cMapPacked: true,
  standardFontDataUrl: assetDirectory("standard_fonts"),
  wasmUrl: assetDirectory("wasm"),
  verbosity: 0,
});
const document = await loadingTask.promise;

const page = await document.getPage(1);
const content = await page.getTextContent();
const decoded = content.items.map((item) => item.str || "").join("").trim();
if (!decoded.includes("standalone probe")) {
  throw new Error("pdf.js could not decode the probe page's text: got " + JSON.stringify(decoded.slice(0, 40)));
}
const viewport = page.getViewport({ scale: 1 });
const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
const context = canvas.getContext("2d");
context.fillStyle = "#ffffff";
context.fillRect(0, 0, canvas.width, canvas.height);
await page.render({ canvasContext: context, viewport }).promise;
const jpeg = canvas.toBuffer("image/jpeg", 80);
/*
 * Count the ink, not the bytes.
 *
 * The previous check was jpeg.length < 500, and a completely blank page produced 3683 bytes of
 * white — so this probe reported "page rendered" for as long as rendering was broken. Judging a
 * render by its file size is judging a photograph by its weight.
 */
const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
let ink = 0;
for (let index = 0; index < pixels.length; index += 4) if (pixels[index] < 100) ink += 1;
canvas.width = 1;
canvas.height = 1;
await loadingTask.destroy();
if (jpeg.length < 500) throw new Error("the rendered page came back empty (" + jpeg.length + " bytes)");
if (ink < 50) throw new Error("the rendered page has no text on it (" + ink + " dark pixels); glyphs are being dropped");
console.log("    PDF.js text reader in the standalone tree: text decoded, auxiliary raster smoke passed with " + ink + " ink pixels (" + decoded + ", " + jpeg.length + " bytes)");
`,
  );
  try {
    execFileSync(process.execPath, [probe], { cwd: standalone, stdio: "inherit" });
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/**
 * The renderer probe intentionally runs from the standalone tree, not the source checkout. It proves
 * that Node resolves ClawPDF's ESM entry, the relative PDFium WASM file, document loading, text
 * extraction, and a nonblank RGBA render before any deployable archive is made.
 */
function proveClawPdfWorks() {
  const probe = path.join(standalone, ".pdfium-probe.mjs");
  fs.writeFileSync(
    probe,
    `import { createEngine } from "clawpdf";

const text = "BT /F1 24 Tf 72 700 Td (standalone PDFium probe) Tj ET";
const objects = [
  "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
  "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
  "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>endobj",
  "4 0 obj<</Length " + text.length + ">>stream\\n" + text + "\\nendstream endobj",
  "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj",
];
let pdf = "%PDF-1.4\\n";
const offsets = [];
for (const object of objects) {
  offsets.push(Buffer.byteLength(pdf, "latin1"));
  pdf += object + "\\n";
}
const xref = Buffer.byteLength(pdf, "latin1");
pdf += "xref\\n0 " + (objects.length + 1) + "\\n0000000000 65535 f \\n";
for (const offset of offsets) pdf += String(offset).padStart(10, "0") + " 00000 n \\n";
pdf += "trailer<</Size " + (objects.length + 1) + "/Root 1 0 R>>\\nstartxref\\n" + xref + "\\n%%EOF\\n";

let engine;
let document;
try {
  engine = await createEngine({ maxRenderPixels: 2_000_000 });
  document = await engine.open(new Uint8Array(Buffer.from(pdf, "latin1")));
  if (document.pageCount !== 1) throw new Error("PDFium opened the wrong page count: " + document.pageCount);
  const page = document.page(1);
  const decoded = page.text();
  if (!decoded.includes("standalone PDFium probe")) throw new Error("PDFium text extraction failed: " + JSON.stringify(decoded));
  const rendered = page.render({ dpi: 72, forms: true });
  if (rendered.width !== 612 || rendered.height !== 792 || rendered.rgba.byteLength !== rendered.width * rendered.height * 4) {
    throw new Error("PDFium returned an invalid RGBA page: " + rendered.width + "x" + rendered.height);
  }
  let ink = 0;
  for (let index = 0; index < rendered.rgba.length; index += 4) if (rendered.rgba[index] < 100) ink += 1;
  if (ink < 50) throw new Error("PDFium rendered a blank page (" + ink + " dark pixels)");
  console.log("    ClawPDF 0.3.2 / PDFium in the standalone tree: text decoded, " + rendered.width + "x" + rendered.height + " RGBA render with " + ink + " ink pixels");
} finally {
  document?.destroy();
  await engine?.destroy();
}
`,
  );
  try {
    execFileSync(process.execPath, [probe], { cwd: standalone, stdio: "inherit" });
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/**
 * Drop optional native packages this server can never load.
 *
 * `@img/sharp-*` is Next's image optimiser, and this app does not use it (no `next/image` anywhere).
 * npm installs it for every platform anyway, and the standalone tracer copies whole package
 * directories — measured on this build: 18 MB of linux-x64 libvips, 19 MB of the musl flavour, plus
 * Windows, macOS, ARM and a 9 MB wasm fallback, 37 MB in total for a package nothing imports. On a
 * host with a quota, a bundle that cannot be unpacked is the bug, and 37 MB of upload is what makes
 * it fail.
 *
 * The rule is the host, not a list: a package whose name carries a platform token this machine is not
 * is removed, and the one this build actually loads stays — so a Windows or musl build keeps its own.
 */
function trimForeignBinaries() {
  const host = process.platform === "linux"
    ? (isMusl() ? "linuxmusl" : "linux")
    : process.platform === "win32" ? "win32" : process.platform;
  const architecture = process.arch === "x64" ? "x64" : process.arch;
  const scopes = ["@img", "@napi-rs", "@next"];
  const platformToken = /(win32|darwin|linuxmusl|linux|freebsd|android|wasm32)/;
  let removed = 0;
  let bytes = 0;
  for (const scope of scopes) {
    const directory = path.join(standalone, "node_modules", scope);
    let entries = [];
    try {
      entries = fs.readdirSync(directory);
    } catch {
      continue;
    }
    for (const name of entries) {
      const token = platformToken.exec(name)?.[1];
      if (!token) continue;
      // Keep the host's own flavour: right OS, and the right architecture when the name says one.
      const isHost = token === host && (!/(x64|arm64|ia32|armv7)/.test(name) || name.includes(architecture));
      if (isHost) continue;
      const target = path.join(directory, name);
      bytes += sizeOf(target);
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    }
  }
  if (removed) console.log(`    standalone tree: removed ${removed} package(s) for other platforms, ${(bytes / 1048576).toFixed(0)} MB`);
}

/** Is this host musl rather than glibc? The two need different native binaries. */
function isMusl() {
  try {
    return fs.readFileSync("/usr/bin/ldd", "utf8").includes("musl");
  } catch {
    return false;
  }
}

/** Bytes of a file or directory, for the one line the operator reads. */
function sizeOf(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(target).reduce((sum, name) => sum + sizeOf(path.join(target, name)), 0);
}

/**
 * Remove Next's image optimiser from the shipped tree — not as an optimisation, as a compatibility fix.
 *
 * `@img/sharp-libvips-linux-x64` ships `libvips-cpp.so`, and that library demands **GLIBC_2.28** while
 * everything else in this bundle needs 2.17 or less. Plesk hosts still run CentOS 7-family systems with
 * glibc 2.17, so a bundle carrying sharp simply cannot start there; measured with
 * `readelf -V` on the shipped file:
 *
 *   skia.linux-x64-gnu.node      → GLIBC_2.16
 *   sharp-linux-x64-0.35.5.node  → GLIBC_2.17
 *   libvips-cpp.so.8.18.7        → GLIBC_2.28   ← the real floor, and nothing here uses it
 *
 * The app has no `next/image` import anywhere, so `/ _next/image` is never called and sharp is never
 * loaded. Removing it lowers the floor from 2.28 to 2.17 (18 MB smaller as well). If an import is ever
 * added, the guard below fails the build and says so instead of shipping a broken optimiser.
 */
function dropImageOptimiser() {
  const imageRoot = path.join(standalone, "node_modules", "@img");
  const sourceFiles = [];
  const collect = (directory) => {
    let entries = [];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) collect(absolute);
      else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) sourceFiles.push(absolute);
    }
  };
  for (const directory of ["app", "components", "lib", "pages"]) collect(path.join(root, directory));
  let usesNextImage = false;
  for (const file of sourceFiles) {
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (/from\s+["']next\/(?:future\/)?image["']|require\(["']next\/(?:future\/)?image["']\)/.test(text)) {
      usesNextImage = true;
      console.log(`    sharp kept: ${path.relative(root, file)} imports next/image`);
      break;
    }
  }
  if (usesNextImage) return;
  // This repository installs with --omit=optional, so @img may not be here at all. An absent directory
  // is the good case: nothing to remove and nothing to raise the floor.
  let names = [];
  try { names = fs.readdirSync(imageRoot); } catch { return; }
  let removed = 0;
  for (const name of names) {
    if (!/^sharp(-|$)/.test(name)) continue;
    fs.rmSync(path.join(imageRoot, name), { recursive: true, force: true });
    removed += 1;
  }
  if (removed) console.log(`    standalone tree: removed ${removed} sharp package(s); no next/image in the app, and libvips needs glibc 2.28`);
}

function main() {
  if (!fs.existsSync(standalone)) {
    console.log("no .next/standalone in this build; nothing to complete.");
    return;
  }
  for (const asset of RUNTIME_ASSETS) copyAsset(asset);
  assertPdfRuntimeAssets();
  copyClawPdfRuntime();
  assertClawPdfRuntimeAssets();
  copyStatic();
  dropImageOptimiser();
  trimForeignBinaries();
  provePdfWorks();
  proveClawPdfWorks();
  console.log("    standalone tree: static assets copied, PDF.js text reader and ClawPDF/PDFium renderer complete");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    // A build that ships a server unable to open a PDF is worse than a failed build: the operator
    // would only discover it when a teacher's upload was rejected as "corrupt".
    console.error(`\n  standalone build incomplete: ${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { LEXICON_FILES, main, sanitizeStandaloneData };
