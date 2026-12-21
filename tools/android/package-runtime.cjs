#!/usr/bin/env node
"use strict";

/**
 * Pack the actual Nomreh server for the on-device Node.js runtime.
 *
 * The Android app still uses the responsive Next.js pages from this repository, but it does not
 * connect to another machine: this archive carries the production Next server, every API route,
 * SQLite-backed storage, the lexicon, and the Android canvas native module. MainActivity extracts it
 * into the app-private directory and starts the embedded Node runtime on loopback.
 *
 * Usage:
 *   node tools/android/package-runtime.cjs --canvas-package /path/to/canvas-android-arm64
 *
 * The Android package is fetched from npm by the build workflow because npm correctly omits
 * Android-only optional binaries when npm ci runs on its Linux build machine.
 */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");

const ROOT = path.resolve(__dirname, "../..");
const STANDALONE = path.join(ROOT, ".next", "standalone");
const STAGE = path.join(ROOT, "tools", "android", ".runtime-stage");
// AAPT2 strips the .gz suffix from pre-compressed assets. Keep the gzip bytes under a neutral
// extension and mark it no-compress in Gradle so Android preserves both the name and contents.
const ASSET = path.join(ROOT, "android", "app", "src", "main", "assets", "nomreh-server.payload");
const LEGACY_ASSET = path.join(ROOT, "android", "app", "src", "main", "assets", "nomreh-server.tar.gz");
const CANVAS_PACKAGE = readFlag("canvas-package") || process.env.NOMREH_ANDROID_CANVAS_PACKAGE ||
  path.join(ROOT, "node_modules", "@napi-rs", "canvas-android-arm64");
const LEXICON = path.join(ROOT, "data", "lexicon", "fa-words.txt");

function readFlag(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? "" : process.argv[index + 1] || "";
}

function copyTree(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(source).sort()) {
    const from = path.join(source, name);
    const to = path.join(destination, name);
    const stat = fs.statSync(from);
    if (stat.isDirectory()) copyTree(from, to);
    else if (stat.isFile()) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
  }
}

function assertPdfRuntime(stage) {
  const required = [
    "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
    "node_modules/pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap",
    "node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf",
    "node_modules/pdfjs-dist/wasm/jbig2.wasm",
    "node_modules/pdfjs-dist/wasm/openjpeg.wasm",
    "node_modules/clawpdf/package.json",
    "node_modules/clawpdf/LICENSE",
    "node_modules/clawpdf/THIRD_PARTY_NOTICES.md",
    "node_modules/clawpdf/dist/index.js",
    "node_modules/clawpdf/dist/engine.js",
    "node_modules/clawpdf/dist/vendor/pdfium.esm.js",
    "node_modules/clawpdf/dist/vendor/pdfium.esm.wasm",
  ];
  const missing = required.filter((relative) => !fs.existsSync(path.join(stage, relative)));
  if (missing.length) throw new Error(`Android server payload is missing PDF.js/PDFium runtime files: ${missing.join(", ")}`);
  const manifestPath = path.join(stage, "node_modules", "clawpdf", "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.name !== "clawpdf" || manifest.version !== "0.3.2" || manifest.license !== "MIT") {
    throw new Error(`Unexpected ClawPDF/PDFium runtime in Android payload: ${manifest.name}@${manifest.version} (${manifest.license})`);
  }
  const wasmPath = path.join(stage, "node_modules", "clawpdf", "dist", "vendor", "pdfium.esm.wasm");
  if (fs.statSync(wasmPath).size < 1_000_000) throw new Error("Android PDFium WASM binary is unexpectedly small.");
  console.log("  Android PDF assets: PDF.js text assets + ClawPDF/PDFium WASM and licenses verified");
}

function pruneForeignCanvas(stage) {
  const napi = path.join(stage, "node_modules", "@napi-rs");
  if (!fs.existsSync(napi)) throw new Error("Next standalone output has no @napi-rs packages; the PDF/image pipeline would not run.");
  for (const name of fs.readdirSync(napi)) {
    if (/^canvas-(?:darwin|freebsd|linux|win32)-/.test(name)) {
      fs.rmSync(path.join(napi, name), { recursive: true, force: true });
    }
  }
  const mainPackage = path.join(napi, "canvas");
  if (fs.existsSync(mainPackage)) {
    for (const name of fs.readdirSync(mainPackage)) {
      if (/^skia\.(?!android-)/.test(name) && name.endsWith(".node")) {
        fs.rmSync(path.join(mainPackage, name), { force: true });
      }
    }
  }
}

function putAndroidCanvas(stage) {
  const entry = path.join(CANVAS_PACKAGE, "package.json");
  if (!fs.existsSync(entry)) {
    throw new Error(`Android Canvas module missing at ${CANVAS_PACKAGE}; fetch @napi-rs/canvas-android-arm64@0.1.100 before packaging.`);
  }
  const metadata = JSON.parse(fs.readFileSync(entry, "utf8"));
  if (metadata.name !== "@napi-rs/canvas-android-arm64" || metadata.version !== "0.1.100" || metadata.os?.[0] !== "android" || metadata.cpu?.[0] !== "arm64") {
    throw new Error(`Unexpected Android canvas package: ${metadata.name}@${metadata.version} (${metadata.os}/${metadata.cpu}).`);
  }
  const native = path.join(CANVAS_PACKAGE, metadata.main || "skia.android-arm64.node");
  if (!fs.existsSync(native) || fs.statSync(native).size < 1024 * 1024) throw new Error("Android canvas native binary is missing or unexpectedly small.");
  const target = path.join(stage, "node_modules", "@napi-rs", "canvas-android-arm64");
  fs.rmSync(target, { recursive: true, force: true });
  copyTree(CANVAS_PACKAGE, target);
  console.log(`  Android PDF/image canvas: ${(fs.statSync(native).size / 1024 / 1024).toFixed(1)} MB`);
}

function writeString(buffer, value, offset, length) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new Error(`ustar field is too long (${bytes.length} > ${length}): ${value}`);
  bytes.copy(buffer, offset);
}

function octal(value, length) {
  const encoded = value.toString(8).padStart(length - 1, "0") + "\0";
  if (encoded.length > length) throw new Error(`ustar octal field overflow: ${value}`);
  return encoded;
}

function splitUstarPath(relative) {
  const bytes = Buffer.byteLength(relative, "utf8");
  if (bytes <= 100) return { name: relative, prefix: "" };
  for (let slash = relative.lastIndexOf("/"); slash > 0; slash = relative.lastIndexOf("/", slash - 1)) {
    const prefix = relative.slice(0, slash);
    const name = relative.slice(slash + 1);
    if (Buffer.byteLength(name, "utf8") <= 100 && Buffer.byteLength(prefix, "utf8") <= 155) return { name, prefix };
  }
  throw new Error(`path cannot be represented in a ustar header: ${relative}`);
}

function makeHeader(relative, size, mode, directory) {
  const block = Buffer.alloc(512, 0);
  const normalized = relative.replaceAll(path.sep, "/");
  const tarPath = directory && !normalized.endsWith("/") ? `${normalized}/` : normalized;
  const { name, prefix } = splitUstarPath(tarPath);
  writeString(block, name, 0, 100);
  writeString(block, octal(mode, 8), 100, 8);
  writeString(block, octal(0, 8), 108, 8);
  writeString(block, octal(0, 8), 116, 8);
  writeString(block, octal(size, 12), 124, 12);
  writeString(block, octal(0, 12), 136, 12);
  writeString(block, "        ", 148, 8);
  writeString(block, directory ? "5" : "0", 156, 1);
  writeString(block, "ustar\0", 257, 6);
  writeString(block, "00", 263, 2);
  writeString(block, prefix, 345, 155);
  let checksum = 0;
  for (const byte of block) checksum += byte;
  writeString(block, `${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return block;
}

function writeTar(stage, tarPath) {
  const descriptor = fs.openSync(tarPath, "w");
  const write = (buffer) => {
    let offset = 0;
    while (offset < buffer.length) offset += fs.writeSync(descriptor, buffer, offset, buffer.length - offset);
  };
  let files = 0;
  let bytes = 0;
  const walk = (directory, prefix = "") => {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stat = fs.statSync(absolute);
      if (stat.isDirectory()) {
        write(makeHeader(relative, 0, 0o755, true));
        walk(absolute, relative);
      } else if (stat.isFile()) {
        const content = fs.readFileSync(absolute);
        write(makeHeader(relative, content.length, 0o644, false));
        write(content);
        const padding = (512 - (content.length % 512)) % 512;
        if (padding) write(Buffer.alloc(padding));
        files += 1;
        bytes += content.length;
      }
    }
  };
  try {
    walk(stage);
    write(Buffer.alloc(1024));
  } finally {
    fs.closeSync(descriptor);
  }
  return { files, bytes };
}

async function main() {
  if (!fs.existsSync(path.join(STANDALONE, "server.js"))) {
    throw new Error(".next/standalone/server.js is missing. Run npm run build:source first; a static-only APK is not the full platform.");
  }
  if (!fs.existsSync(path.join(STANDALONE, "node_modules", "next", "package.json"))) {
    throw new Error("Next.js is missing from .next/standalone/node_modules.");
  }
  if (!fs.existsSync(path.join(STANDALONE, ".next", "static"))) {
    throw new Error("Next static chunks have not been copied into .next/standalone/.next/static.");
  }

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  copyTree(STANDALONE, STAGE);
  assertPdfRuntime(STAGE);
  const publicDirectory = path.join(ROOT, "public");
  if (fs.existsSync(publicDirectory)) copyTree(publicDirectory, path.join(STAGE, "public"));
  // Plesk's nginx bundle may have a second public/_next/static mirror. The embedded Next server
  // serves the matching .next/static tree itself, so do not double the APK payload with that copy.
  fs.rmSync(path.join(STAGE, "public", "_next", "static"), { recursive: true, force: true });
  if (fs.existsSync(LEXICON)) copyTree(path.dirname(LEXICON), path.join(STAGE, "data", "lexicon"));
  pruneForeignCanvas(STAGE);
  putAndroidCanvas(STAGE);

  const tarPath = path.join(path.dirname(ASSET), "nomreh-server.tar");
  fs.mkdirSync(path.dirname(ASSET), { recursive: true });
  fs.rmSync(tarPath, { force: true });
  fs.rmSync(ASSET, { force: true });
  fs.rmSync(LEGACY_ASSET, { force: true });
  const stats = writeTar(STAGE, tarPath);
  await pipeline(fs.createReadStream(tarPath), zlib.createGzip({ level: 9 }), fs.createWriteStream(ASSET));
  fs.rmSync(tarPath, { force: true });
  fs.rmSync(STAGE, { recursive: true, force: true });

  const size = fs.statSync(ASSET).size;
  if (size < 5 * 1024 * 1024) throw new Error(`Server payload is only ${(size / 1024 / 1024).toFixed(1)} MB; expected the actual application, not just the setup page.`);
  console.log(`  Android platform payload: ${stats.files} files, ${(stats.bytes / 1024 / 1024).toFixed(1)} MB unpacked → ${(size / 1024 / 1024).toFixed(1)} MB compressed`);
  console.log(`  ${path.relative(ROOT, ASSET)}`);
}

main().catch((error) => {
  console.error(`Android runtime packaging failed: ${error.message || error}`);
  process.exit(1);
});
